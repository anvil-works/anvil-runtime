(ns anvil.runtime.tables.split.copy-test
  (:require [clojure.test :refer :all]
            [anvil.runtime.tables.split.copy :as copy])
  (:import (java.sql Connection SQLException)
           (org.postgresql PGConnection)
           (org.postgresql.copy CopyIn CopyOut)))

(def ^:private abort-copy-in! @#'copy/abort-copy-in!)
(def ^:private abort-copy-out! @#'copy/abort-copy-out!)

(defn- fake-connection
  "A pgjdbc connection that records whether it was killed (Connection.abort), and whose
   cancelQuery throws cancel-error if one is given."
  [killed? & [cancel-error]]
  (reify
    PGConnection
    (cancelQuery [_] (when cancel-error (throw cancel-error)))
    Connection
    (abort [_ executor] (.execute executor #(reset! killed? true)))))

(defn- fake-copy-out
  "An active COPY TO STDOUT whose remaining messages are `messages`, after which reading
   throws end-error, or reports the end of the stream if end-error is nil."
  [messages end-error]
  (let [remaining (atom messages)]
    (reify CopyOut
      (isActive [_] true)
      (readFromCopy [_]
        (if-let [[m & more] (seq @remaining)]
          (do (reset! remaining more) m)
          (if end-error (throw end-error) nil))))))

(defn- fake-copy-in [cancel-error]
  (reify CopyIn
    (isActive [_] true)
    (cancelCopy [_] (when cancel-error (throw cancel-error)))))

(defn- sql-error [state]
  (SQLException. (str "error " state) state))

(deftest abort-copy-out-test
  (testing "A drain that ends with the server's cancellation leaves the connection alone"
    (let [killed? (atom false)]
      (abort-copy-out! (fake-connection killed?) (fake-copy-out [(byte-array 1) (byte-array 1)] (sql-error "57014")))
      (is (false? @killed?))))

  (testing "A stream that ends before the cancel arrives leaves the connection alone"
    (let [killed? (atom false)]
      (abort-copy-out! (fake-connection killed?) (fake-copy-out [(byte-array 1)] nil))
      (is (false? @killed?))))

  (testing "Any other error while draining kills the connection and propagates"
    (let [killed? (atom false)
          e (sql-error "08006")]
      (is (identical? e (try (abort-copy-out! (fake-connection killed?) (fake-copy-out [] e)) nil
                             (catch SQLException thrown thrown))))
      (is (true? @killed?))))

  (testing "Failing to send the cancel request kills the connection and propagates"
    (let [killed? (atom false)
          e (sql-error "08001")]
      (is (identical? e (try (abort-copy-out! (fake-connection killed? e) (fake-copy-out [] nil)) nil
                             (catch SQLException thrown thrown))))
      (is (true? @killed?)))))

(deftest abort-copy-in-test
  (testing "A successful CopyFail leaves the connection alone"
    (let [killed? (atom false)]
      (abort-copy-in! (fake-connection killed?) (fake-copy-in nil))
      (is (false? @killed?))))

  (testing "A failed CopyFail kills the connection and propagates"
    (let [killed? (atom false)
          e (sql-error "08P01")]
      (is (identical? e (try (abort-copy-in! (fake-connection killed?) (fake-copy-in e)) nil
                             (catch SQLException thrown thrown))))
      (is (true? @killed?)))))

(deftest abort-while-handling-test
  (testing "A failure to abort is attached to the error already propagating, not substituted for it"
    (let [original (RuntimeException. "original")
          abort-failure (sql-error "08006")]
      (#'copy/abort-while-handling! original #(throw abort-failure))
      (is (= [abort-failure] (vec (.getSuppressed original)))))))
