(ns anvil.runtime.tables.split.copy
  "Bulk transfer of split-table rows between two databases using Postgres COPY over pgjdbc.

   A split-to-split clone preserves row IDs, and link columns store bare row IDs (the target
   table ID lives in the column spec), so the rows need no rewriting: they can be streamed
   byte-for-byte from `COPY ... TO STDOUT` on the source into `COPY ... FROM STDIN` on the
   destination. Columns are matched by column ID, because the SQL column names chosen on each
   side are not guaranteed to be identical."
  (:require [anvil.runtime.tables.split.sql :as sql]
            [anvil.util :as util]
            [clojure.tools.logging :as log])
  (:import (java.sql Connection SQLException)
           (java.util.concurrent Executor)
           (org.postgresql PGConnection)
           (org.postgresql.copy CopyIn CopyOut)))

(defn- pg-connection
  "Returns the underlying pgjdbc connection of a clojure.java.jdbc db-spec's open connection, or nil
   if the spec has no open connection or it does not wrap a pgjdbc connection."
  ^PGConnection [{:keys [^Connection connection]}]
  (when (and connection (.isWrapperFor connection PGConnection))
    (.unwrap connection PGConnection)))

(defn- kill-and-rethrow!
  "For when conn's protocol state can no longer be trusted: closes its socket at once
   (Connection.abort), without talking to the server, so that the pool discards the connection
   rather than handing it to someone else. Then rethrows t."
  [^PGConnection conn ^Throwable t]
  (try
    (.abort ^Connection conn (reify Executor (execute [_ r] (.run ^Runnable r))))
    (catch Throwable abort-failure
      (.addSuppressed t abort-failure)))
  (throw t))

(defn- abort-copy-in! [^PGConnection dest-conn ^CopyIn in]
  ;; Sends CopyFail and consumes the server's expected error response, leaving the connection in
  ;; sync. pgjdbc only throws here if that didn't happen.
  (when (.isActive in)
    (try
      (.cancelCopy in)
      (catch Throwable t
        (kill-and-rethrow! dest-conn t)))))

(defn- abort-copy-out! [^PGConnection src-conn ^CopyOut out]
  ;; CopyOut.cancelCopy only sends the cancel request and unlocks; it does not consume the data
  ;; still in flight or the server's error, which would leave the connection desynchronised for
  ;; whoever uses it next (starting with our own ROLLBACK). So ask the server to cancel, then drain
  ;; the stream until it ends or reports the cancellation (SQLSTATE 57014), both of which pgjdbc
  ;; handles properly. Anything else means we no longer know the connection's state.
  (when (.isActive out)
    (try
      (.cancelQuery src-conn)
      (while (.readFromCopy out))
      (catch Throwable t
        (if (and (instance? SQLException t) (= "57014" (.getSQLState ^SQLException t)))
          (log/debug "COPY TO STDOUT stopped after cancellation")
          (kill-and-rethrow! src-conn t))))))

(defn- abort-while-handling!
  "Calls abort! while t is already propagating: a failure to abort is attached to t rather than
   replacing it."
  [^Throwable t abort!]
  (try
    (abort!)
    (catch Throwable abort-failure
      (.addSuppressed t abort-failure))))

(defn- pump!
  "Streams one COPY from src-conn to dest-conn, one COPY data message at a time, on the calling
   thread. Calls (on-progress n) with the number of messages streamed so far after each one; in
   text format the server sends one message per row. Returns the number of rows the destination
   reports from endCopy. On any error, aborts both sides, logs the error and rethrows it."
  [^PGConnection src-conn ^PGConnection dest-conn {:keys [COPY-OUT-SQL COPY-IN-SQL on-progress]}]
  (let [^CopyOut out (.copyOut (.getCopyAPI src-conn) COPY-OUT-SQL)]
    (try
      (let [^CopyIn in (.copyIn (.getCopyAPI dest-conn) COPY-IN-SQL)]
        (try
          (loop [n 0]
            (if-let [^bytes buf (.readFromCopy out)]
              (let [n (inc n)]
                (.writeToCopy in buf 0 (alength buf))
                (when on-progress
                  (on-progress n))
                (recur n))
              (.endCopy in)))
          (catch Throwable t
            (abort-while-handling! t #(abort-copy-in! dest-conn in))
            (throw t))))
      (catch Throwable t
        (abort-while-handling! t #(abort-copy-out! src-conn out))
        (log/error t (str "Error streaming " COPY-OUT-SQL " into " COPY-IN-SQL))
        (throw t)))))

(defn- column-ids-where
  "IDs (as strings) of the columns present on both sides whose spec satisfies pred."
  [{from-columns :columns} {to-columns :columns} pred]
  (for [[col-id-kw col-spec] to-columns
        :when (and (contains? from-columns col-id-kw)
                   (pred col-spec))]
    (util/preserve-slashes col-id-kw)))

(defn- in-main-table? [{:keys [type]}]
  ;; Unresolved columns have no SQL column; link-to-many columns live in link tables.
  (not (#{"unresolved" "unresolvedArray" "liveObjectArray"} type)))

(defn- link-to-many? [{:keys [type]}]
  (= "liveObjectArray" type))

(defn- SOURCE-COLUMN-EXPR [from-table-record col-id copy-media?]
  (if (and (not copy-media?)
           (= "media" (get-in from-table-record [:columns (keyword col-id) :type])))
    "NULL::media"
    (sql/COLUMN-NAME from-table-record col-id)))

(defn- COPY-TABLE-OUT-SQL [from-table-record col-ids copy-media?]
  (str "COPY (SELECT "
       (sql/COMMA-SEPARATED (cons "_id" (for [col-id col-ids]
                                          (SOURCE-COLUMN-EXPR from-table-record col-id copy-media?))))
       " FROM " (sql/TABLE-NAME from-table-record)
       ") TO STDOUT"))

(defn- COPY-TABLE-IN-SQL [to-table-record col-ids]
  (str "COPY " (sql/TABLE-NAME to-table-record)
       " (" (sql/COMMA-SEPARATED (cons "_id" (for [col-id col-ids]
                                                (sql/COLUMN-NAME to-table-record col-id))))
       ") FROM STDIN"))

(defn- COPY-LINK-TABLE-OUT-SQL [from-table-record col-id]
  (str "COPY (SELECT from_row, to_row, idx FROM " (sql/LINK-TABLE-NAME from-table-record col-id) ") TO STDOUT"))

(defn- COPY-LINK-TABLE-IN-SQL [to-table-record col-id]
  (str "COPY " (sql/LINK-TABLE-NAME to-table-record col-id) " (from_row, to_row, idx) FROM STDIN"))

(defn copy-table-rows!
  "Copies every row of the split table `from`, and every row of its link tables, into the split
   table `to`, which must already exist with matching columns (by column ID). Row IDs are
   preserved. Both db-specs must be inside transactions whose connections unwrap to a
   PGConnection; the copy runs inside those transactions. The main table and each link table are
   read by separate statements, so the source transaction must be REPEATABLE READ (or stricter)
   for them to see the same snapshot.

   Options:
     :copy-media?  when false, media columns are written as NULL.
     :on-progress  called with the number of main-table rows streamed so far, as they stream.

   Returns the number of rows inserted into the main table."
  [db-src db-dest {from-table-record :from, to-table-record :to} {:keys [copy-media? on-progress]}]
  (let [src-conn (or (pg-connection db-src)
                     (throw (IllegalStateException. "Source connection does not support COPY")))
        dest-conn (or (pg-connection db-dest)
                      (throw (IllegalStateException. "Destination connection does not support COPY")))
        col-ids (column-ids-where from-table-record to-table-record in-main-table?)
        rows (pump! src-conn dest-conn {:COPY-OUT-SQL (COPY-TABLE-OUT-SQL from-table-record col-ids copy-media?)
                                        :COPY-IN-SQL  (COPY-TABLE-IN-SQL to-table-record col-ids)
                                        :on-progress  on-progress})]
    (doseq [col-id (column-ids-where from-table-record to-table-record link-to-many?)]
      (pump! src-conn dest-conn {:COPY-OUT-SQL (COPY-LINK-TABLE-OUT-SQL from-table-record col-id)
                                 :COPY-IN-SQL  (COPY-LINK-TABLE-IN-SQL to-table-record col-id)}))
    rows))
