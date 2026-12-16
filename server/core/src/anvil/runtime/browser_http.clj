(ns anvil.runtime.browser-http
  (:use [org.httpkit.server]
        [clj-commons.slingshot :only [throw+ try+]]
        [anvil.runtime.util])
  (:require [clojure.data.json :as json]
            [crypto.random :as random]
            [anvil.dispatcher.core :as dispatcher]
            [anvil.dispatcher.serialisation.core :as serialisation]
            [anvil.runtime.app-log :as app-log]
            [anvil.runtime.browser-ws :as browser-ws]
            [anvil.runtime.browser-ws :refer [process-log-data]]
            [anvil.util :as util]
            [clojure.java.io :as io]
            [medley.core :refer [filter-keys]]
            [clojure.string :as str]))

;; Hookable functions. on-http-call-end fires at most once per request: just before the
;; final response frame is serialised (so hooks can append trailing frames to the multipart
;; response via ::send-message!), or on channel close if the call never finished cleanly.
(defonce on-http-call-start (fn [connection] nil))
(defonce on-http-call-end (fn [connection] nil))

(def set-browser-http-hooks! (util/hook-setter [on-http-call-start on-http-call-end]))

(defn- file->blob [{file :tempfile}]
  (with-open [input-stream (io/input-stream file)
              baos (java.io.ByteArrayOutputStream.)]
    ;; io/copy ensures all bytes are read, even if InputStream.read() doesn't read everything in one call
    (io/copy input-stream baos)
    (.toByteArray baos)))

(defn- get-json-data [request] (json/read-str (get-in request [:multipart-params "json-data"]) :key-fn keyword))

(defn- extract-integers-from-key [k]
  (->> k
       (re-seq #"\d+")
       (map #(Integer/parseInt %))))

(defn- compare-keys [k1 k2]
  (let [[i1 j1] (extract-integers-from-key k1)
        [i2 j2] (extract-integers-from-key k2)]
    (compare [i1 j1] [i2 j2])))

(defn- clean-chunk-keys [k data]
  (->> data
       (filter-keys #(str/starts-with? % k))
       (into (sorted-map-by compare-keys))
       vals))

(comment
  (let [test-data {"chunk-json-1-1" "A"
                   "chunk-json-2-1" "D"
                   "chunk-json-1-2" "B"
                   "chunk-json-1-12" "C"
                   "other-key" "E"}
        expected-result ["A" "B" "C" "D"]]
    (= expected-result (clean-chunk-keys "chunk-json" test-data)))
  ;
  )

(defn- clean-chunk-headings [data]
  (->> data
       (clean-chunk-keys "chunk-json")
       (map #(json/read-str % :key-fn keyword))))

(defn- clean-chunk-data [data]
  (->> data
       (clean-chunk-keys "chunk-data")
       (map file->blob)))

(defn- process-chunk-data [request deserialiser]
  (let [data (dissoc (:multipart-params request) "json-data")
        chunk-headings (clean-chunk-headings data)
        chunk-data (clean-chunk-data data)]
    (doseq [[header data] (map vector chunk-headings chunk-data)]
      (serialisation/processBlobHeader deserialiser header)
      (serialisation/processBlob deserialiser data))))

(defn- send-headers [channel]
  ;; The client parses all JSON and binary parts itself; multipart/mixed is sufficient.
  ;; Safari cancels fetch responses labelled multipart/x-mixed-replace.
  (send! channel {:headers {"Content-Type" (str "multipart/mixed;boundary=" serialisation/boundary)}} false))

(defn- get-session-liveobject-secret [app-session]
  (-> (swap! app-session
             (fn [x] (if-not (:liveobject-secret x)
                       (assoc x :liveobject-secret (random/base64 128))
                       x)))
      (:liveobject-secret)))

(defn- mk-serial-responder [channel session-liveobject-secret call-ended! request-id]
  (fn [resp call-finished?]
    (when call-finished?
      (call-ended!))
    (serialisation/serialise-to-http!
     (assoc resp :id request-id) channel true session-liveobject-secret #(when call-finished? (close channel)))))

(defn- do-deserialization [deserialiser responder data]
  (try+
   (let [deserialised-data (serialisation/deserialise deserialiser data)
         live-object (serialisation/loadLiveObject deserialiser (:liveObjectCall deserialised-data))]
     [deserialised-data live-object])
   (catch :anvil/invalid-mac e
     (responder {:error {:type    "anvil.server.InvalidObjectError"
                         :message "Error processing object from expired session"
                         :trace   [["<rpc>", 0]]}}
                true)
     nil)))

(defn- process-call-data [data {:keys [app-id app-session environment app-origin] :as request} app-yaml deserialiser serial-responder]
  (let [{call-error :error call-origin :origin call-stack :call-stack}
        (browser-ws/authorize-browser-call environment app-session data)
        request-template {:app           app-yaml
                          :app-id        app-id
                          :environment   environment
                          :app-origin    app-origin
                          :origin        call-origin
                          :session-state app-session
                          :use-quota?    true
                          :call-stack    call-stack}
        func (or (:command data) (:method (:liveObjectCall data)))
        request-id (:id data)
        responder (serial-responder request-id)
        ;; respond causes the dispatcher to return update doesn't (e.g. print output)
        return-path {:respond!
                     (fn [data]
                       (responder data true))
                     :update!
                     (fn [{:keys [output] :as r}]
                       (if (string? output)
                         (do
                           (app-log/record-event! app-session nil "print" output nil)
                           (when (browser-ws/share-server-logs-with-client? environment app-session)
                             (responder r false)))
                         (responder r false)))}]
    (if call-error
      (responder {:error call-error} true)
      (when-let [[deserialised-data live-object] (do-deserialization deserialiser responder data)]
        (dispatcher/dispatch! (assoc request-template
                                     :vt_global (:vt_global deserialised-data)
                                     :call (assoc (select-keys deserialised-data [:args :kwargs])
                                                  :func func
                                                  :live-object live-object))
                              return-path)))))

(defn- process-data [request app-yaml deserialiser serial-responder]
  (let [data (get-json-data request)]
    (case (:type data)
      "CALL" (do
               (process-call-data data request app-yaml deserialiser serial-responder)
               (process-chunk-data request deserialiser))
      "LOG" (process-log-data data request)
      "CLIENT_TEST_EVENT" (let [request-id (:id data)
                                responder (serial-responder request-id)]
                            (browser-ws/on-client-test-event! request data
                                                              (fn [resp]
                                                                (responder (assoc resp :type "CLIENT_TEST_EVENT_ACK") true)))))))

(defn http-handler [{:keys [app-id app-session environment app-origin] :as request} app-yaml]
  (with-channel request channel
    (let [session-liveobject-secret (get-session-liveobject-secret app-session)
          deserialiser (serialisation/mk-Deserialiser {:origin :client, :get-session-liveobject-key (constantly session-liveobject-secret)})
          connection {:connection-id (random/base32 21)
                      :environment environment
                      :app-session app-session
                      ;; Same key as browser-ws connections, so platform hooks can treat both alike
                      ::browser-ws/send-message! (fn [msg]
                                                   (serialisation/serialise-to-http! (assoc msg :id (str "evt" (random/base32 10))) channel true session-liveobject-secret (fn [])))}
          ended? (atom false)
          call-ended! (fn []
                        (when (compare-and-set! ended? false true)
                          (on-http-call-end connection)))
          serial-responder (partial mk-serial-responder channel session-liveobject-secret call-ended!)]
      (on-close channel (fn [reason] (call-ended!)))
      (on-http-call-start connection)
      (send-headers channel)
      (process-data request app-yaml deserialiser serial-responder))))


