(ns anvil.dispatcher.native-rpc-handlers.google.drive-test
  (:require [clojure.test :refer [deftest is testing]]
            [clj-commons.slingshot :refer [try+]]
            [anvil.dispatcher.native-rpc-handlers.google.drive :as drive]
            [anvil.dispatcher.native-rpc-handlers.util :as rpc-util]
            [org.httpkit.client :as http])
  (:import (anvil.dispatcher.types BlobMedia)))

(def ^:private ok-response {:status 200 :headers {:content-type "text/plain"} :body (.getBytes "file contents")})

(defn- download-as-google-user
  "Calls get-content as a client with Google user credentials, which skip the Drive whitelist.
   responses maps each URL to its stubbed HTTP response; any other URL gets ok-response.
   Returns the result or server error, and the URLs the server fetched."
  ([url] (download-as-google-user url {}))
  ([url responses]
   (let [fetched (atom [])]
     (with-redefs [http/request (fn [req _callback]
                                  ;; http-kit must not follow redirects itself, or get-content couldn't check them
                                  (is (false? (:follow-redirects req)))
                                  (swap! fetched conj (:url req))
                                  (delay (get responses (:url req) ok-response)))]
       (binding [rpc-util/*session-state* (atom {})
                 rpc-util/*client-request?* true]
         {:result  (try+ (drive/get-content nil url "google-user")
                         (catch map? e e))
          :fetched @fetched})))))

(defn- redirect-to [location]
  {:status 302 :headers {:location location}})

(defn- refused? [{:keys [result]}]
  (= "Cannot download file: Not a Google Drive download URL" (:anvil/server-error result)))

(def ^:private drive-url "https://www.googleapis.com/drive/v2/files/abc123?alt=media&source=downloadUrl")
(def ^:private old-drive-url "https://doc-0s-9g-docs.googleusercontent.com/docs/securesc/abc/def/123/456/789?e=download")

(deftest get-content-only-fetches-google-download-urls
  (testing "A Drive download URL is fetched"
    (let [{:keys [result fetched]} (download-as-google-user drive-url)]
      (is (= [drive-url] fetched))
      (is (instance? BlobMedia result))
      (is (= "file contents" (String. (.getBytes ^BlobMedia result))))))

  (testing "An older googleusercontent.com Drive download URL is fetched"
    (let [{:keys [result fetched]} (download-as-google-user old-drive-url)]
      (is (= [old-drive-url] fetched))
      (is (instance? BlobMedia result))))

  (doseq [url ["http://169.254.169.254/latest/meta-data/"
               "http://www.googleapis.com/drive/v2/files/abc123?alt=media"
               "https://www.googleapis.com.example.com/drive/v2/files/abc123"
               "https://www.googleapis.com@example.com/drive/v2/files/abc123"
               "https://example.com/#@www.googleapis.com/drive/v2/files/abc123"
               "https://192-0-2-1.bc.googleusercontent.com/"
               "not a url"]]
    (testing (str "Other URLs are refused without a request: " url)
      (let [{:keys [fetched] :as download} (download-as-google-user url)]
        (is (empty? fetched))
        (is (refused? download))))))

(deftest get-content-checks-each-redirect
  (testing "A redirect to another Drive download host is followed"
    (let [{:keys [result fetched]} (download-as-google-user drive-url {drive-url (redirect-to old-drive-url)})]
      (is (= [drive-url old-drive-url] fetched))
      (is (instance? BlobMedia result))))

  (testing "A relative redirect is resolved against the URL that returned it"
    (let [{:keys [fetched]} (download-as-google-user drive-url {drive-url (redirect-to "/drive/v2/files/def456?alt=media")})]
      (is (= [drive-url "https://www.googleapis.com/drive/v2/files/def456?alt=media"] fetched))))

  (doseq [location ["http://169.254.169.254/" "//example.com/"]]
    (testing (str "A redirect away from Drive download hosts is refused without a request: " location)
      (let [{:keys [fetched] :as download} (download-as-google-user drive-url {drive-url (redirect-to location)})]
        (is (= [drive-url] fetched))
        (is (refused? download)))))

  (testing "Redirects stop after a limit"
    (let [{:keys [result fetched]} (download-as-google-user drive-url {drive-url (redirect-to drive-url)})]
      (is (= 11 (count fetched)))
      (is (= "Google Drive download failed (too many redirects)" (:anvil/server-error result))))))

(deftest get-content-reports-failed-downloads
  (let [{:keys [result]} (download-as-google-user drive-url
                                                  {drive-url {:status 404 :headers {:content-type "text/html"} :body (.getBytes "Not found")}})]
    (is (= "Google Drive download failed (code 404)" (:anvil/server-error result)))))
