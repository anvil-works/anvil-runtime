(ns anvil.runtime.tables.v2.export-test
  (:require [anvil.dispatcher.types :as types]
            [anvil.runtime.tables.v2.export :as export]
            [clojure.java.jdbc :as jdbc]
            [clojure.test :refer :all])
  (:import (anvil.dispatcher.types BlobMedia)
           (java.sql Connection PreparedStatement)))

(def ^:private stub-connection
  (reify Connection
    (prepareStatement [_ _sql]
      (reify PreparedStatement
        (setFetchSize [_ _])
        (setLong [_ _ _])
        (setString [_ _ _])
        (executeQuery [_] nil)))))

(defn- export-row-data [table-record db-row include-media?]
  (with-redefs [jdbc/result-set-seq (constantly [db-row])
                export/load-combined-blob-media (fn [_ _ _ _] (types/->BlobMedia "text/plain" (.getBytes "hi") "a.txt"))]
    (let [[[_ get-rows]] (seq (export/lazy-export-data stub-connection [table-record] include-media?))]
      (:data (first (get-rows))))))

(def ^:private columns {:m {:type "media"} :s {:type "string"}})

(deftest lazy-export-data-media-test
  (doseq [[label storage db-row] [["split" {:split true} {:id 1 :table_id 10 :bytes_0 (.getBytes "hi")
                                                          :data {:m {:content_type "text/plain" :name "a.txt"} :s "x"}}]
                                  ["combined" {} {:id 1 :table_id 10 :data {:m 12345 :s "x"}}]]
          :let [table-record {:id 10 :storage storage :columns columns}]]
    (testing label
      (testing "media is loaded when included"
        (let [{:keys [m s]} (export-row-data table-record db-row true)]
          (is (instance? BlobMedia m))
          (is (= ["text/plain" "a.txt" "hi"] [(.getContentType ^BlobMedia m) (.getName ^BlobMedia m) (String. (.getBytes ^BlobMedia m))]))
          (is (= "x" s))))
      (testing "media is nil, not a raw storage value, when not included"
        (is (= {:m nil :s "x"} (export-row-data table-record db-row false)))))))
