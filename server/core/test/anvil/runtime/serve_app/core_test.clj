(ns anvil.runtime.serve-app.core-test
  (:require [anvil.runtime.app-data :as app-data]
            [anvil.runtime.serve-app.core :as serve-app]
            [anvil.runtime.util :as runtime-util]
            [clojure.test :refer [deftest is]])
  (:import (java.io StringReader)))

(deftest startup-error-explains-dependency-permission-denial
  (let [main-app {:id "Main" :dep_ids {"widgets" "PrivateWidgets"}}
        private-app {:id "PrivateWidgets" :name "Private Widgets" :can_depend false}]
    (with-redefs [app-data/get-app-info-insecure (constantly main-app)
                  app-data/get-version-spec-for-environment (constantly {:branch "master"})
                  app-data/get-app-info-with-can-depend (constantly private-app)
                  app-data/get-app-content (fn [_ _]
                                             {:content {:dependencies [{:dep_id "widgets" :version {:dev true}}]}})
                  runtime-util/runtime-client-resource (fn [_ _] (StringReader. "{{anvil-error}}"))
                  runtime-util/get-static-origin (constantly "https://example.test")]
      (let [{:keys [status body]} (serve-app/serve-request-to-app-url {:app-id "Main" :uri "/"} nil identity)]
        (is (= 500 status))
        (is (= "This app does not have permission to load one of its dependencies."
               body))))))
