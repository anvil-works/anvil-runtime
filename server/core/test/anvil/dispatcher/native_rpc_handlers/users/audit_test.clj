(ns anvil.dispatcher.native-rpc-handlers.users.audit-test
  (:require [anvil.dispatcher.native-rpc-handlers.users.audit :as audit]
            [anvil.dispatcher.native-rpc-handlers.users.core :as users]
            [anvil.dispatcher.native-rpc-handlers.users.fido :as fido]
            [anvil.dispatcher.native-rpc-handlers.users.util :as user-util]
            [anvil.dispatcher.native-rpc-handlers.util :as rpc-util]
            [anvil.runtime.app-log :as app-log]
            [anvil.runtime.tables.util :as tables-util]
            [anvil.runtime.tables.v2.rpc :as table-rpc]
            [anvil.util :as anvil-util]
            [clojure.java.jdbc :as jdbc]
            [clojure.string :as str]
            [clojure.test :refer :all]
            [slingshot.slingshot :refer [throw+ try+]]))

(defn- recorded-events [f]
  (let [events (atom [])]
    (with-redefs [app-log/record-event! (fn [_session _trace-id type log-text data & _]
                                          (swap! events conj [type log-text data]))]
      (f))
    @events))

(deftest events-are-recorded-only-when-switched-on-and-allowed
  (let [record! #(audit/record-event! % "login" "user@test.com")]
    (is (= [["users_audit" "Login: user@test.com" {:event "login" :email "user@test.com"}]]
           (recorded-events #(record! {:audit_logging true}))))
    (is (empty? (recorded-events #(record! {}))))
    (testing "the app's plan does not include audit logging"
      (with-redefs [user-util/audit-logging-allowed? (constantly false)]
        (is (empty? (recorded-events #(record! {:audit_logging true}))))))))

(deftest a-logging-failure-does-not-fail-the-authentication-action
  (with-redefs [app-log/record-event! (fn [& _] (throw (RuntimeException. "log DB down")))]
    (is (nil? (audit/record-event! {:audit_logging true} "login" "user@test.com"))))
  (with-redefs [user-util/audit-logging-allowed? (fn [& _] (throw (RuntimeException. "plan lookup failed")))]
    (is (empty? (recorded-events #(audit/record-event! {:audit_logging true} "login" "user@test.com"))))))

(deftest signup-events-are-written-once-in-order-after-the-transaction-commits
  (let [signup! #(users/add-new-user-from-signup :use_email {:table_id "users-table" :audit_logging true}
                                                 "User@test.com" {} {})]
    (binding [rpc-util/*session-state* (atom {})]
      (with-redefs [jdbc/db-transaction* (fn [db f & _] (f db))
                    tables-util/db (fn [] (or tables-util/*current-db-transaction* {}))
                    user-util/get-user-props (fn [] {:table_id "users-table" :audit_logging true})
                    user-util/add-new-user (fn [& _] :user-row)
                    user-util/row-to-map (fn [_] {})
                    user-util/validate-enabled-user! (fn [_])
                    user-util/get-in-user-row (fn [_ k & _] (when (= k :email) "user@test.com"))
                    user-util/update-user-row-creating-cols-as-necessary (fn [& _])
                    users/required-permission->can-login-automatically? (fn [& _] true)
                    users/add-login-session-data (fn [_])
                    users/set-last-email-cookie (fn [& _])
                    users/set-remember-me-cookie-and-update-row (fn [& _] true)]
        (testing "a transaction that conflicts once, so its body runs twice"
          (let [runs (atom 0)
                events (recorded-events
                         (fn []
                           (tables-util/with-table-transaction
                             (signup!)
                             (when (= 1 (swap! runs inc))
                               (throw+ {:anvil/server-error "Conflict" :type "anvil.tables.TransactionConflict"})))))]
            (is (= 2 @runs))
            (is (= ["Signup: user@test.com" "Login: user@test.com"] (map second events)))))
        (testing "a transaction that is rolled back"
          (is (empty? (recorded-events
                        #(try
                           (tables-util/with-table-transaction
                             (signup!)
                             (throw (RuntimeException. "rolled back")))
                           (catch RuntimeException _))))))
        (testing "a login outside a transaction is written straight away"
          (is (= ["Login: user@test.com"] (map second (recorded-events #(users/login! :user-row false))))))))))

(deftest caller-supplied-values-are-made-safe-to-store
  (let [[[_ _ data]] (recorded-events #(audit/record-event! {:audit_logging true} "login_failed"
                                                             (str "a\u0000b" (apply str (repeat 5000 "c")))))]
    (is (= 320 (count (:email data))))
    (is (str/starts-with? (:email data) "abc")))
  (testing "truncation does not leave half of a surrogate pair, which the log DB rejects"
    (let [[[_ log-text data]] (recorded-events #(audit/record-event! {:audit_logging true} "login_failed"
                                                                     (str (apply str (repeat 319 "a")) "\ud83d\ude00")))]
      (is (= (apply str (repeat 319 "a")) (:email data)))
      (is (not (re-find #"\p{Cs}" log-text)))))
  (testing "a line break cannot forge a second log line"
    (let [[[_ log-text _]] (recorded-events #(audit/record-event! {:audit_logging true} "login_failed" "a\nb"))]
      (is (= "Failed login: ab" log-text)))))

(defn- login-with-email-events [{:keys [password-correct? require-mfa? expected-error-type]}]
  (binding [rpc-util/*session-state* (atom {:users {}})]
    (with-redefs [user-util/get-user-props (fn [] {:table_id "users-table" :use_email true :audit_logging true
                                                   :require_mfa require-mfa?})
                  table-rpc/validate-fetch-request identity
                  user-util/table-get-from-email-check-enabled-and-validate (fn [_ _ _] :user-row)
                  user-util/get-in-user-row (fn [_ k & [_default]]
                                              (case k
                                                :confirmed_email true
                                                :n_password_failures 0
                                                :mfa []
                                                nil))
                  user-util/record-login-failure! (fn [_])
                  anvil-util/bcrypt-checkpw (fn [_ _] password-correct?)
                  user-util/user-row->v1-id-str (fn [_] "[users-table,1]")]
      (recorded-events
        #(try+
           (users/login-with-email {} "user@test.com" "password")
           (is false "Expected the login to be refused")
           (catch :anvil/server-error {:keys [type]}
             (is (= expected-error-type type) "The original error reaches the caller")))))))

(deftest failed-email-logins-are-recorded
  (is (= [["users_audit" "Failed login: user@test.com (Incorrect email address or password)"
           {:event "login_failed" :email "user@test.com" :reason "Incorrect email address or password"}]]
         (login-with-email-events {:password-correct? false :expected-error-type "anvil.users.AuthenticationFailed"})))
  (testing "a correct password that still needs a second factor is not a failed login"
    (is (= ["mfa_required"]
           (map #(:event (nth % 2)) (login-with-email-events {:password-correct? true :require-mfa? true
                                                                     :expected-error-type "anvil.users.MFARequired"}))))))

(deftest wrong-password-when-adding-a-2fa-method-is-recorded
  (binding [rpc-util/*session-state* (atom {:users {:logged-in-id "[users-table,1]"}})]
    (with-redefs [user-util/get-user-props (fn [] {:table_id "users-table" :audit_logging true})
                  user-util/table-get-row-by-id (fn [& _] :user-row)
                  user-util/get-in-user-row (fn [_ k & _] (when (= k :email) "user@test.com"))
                  user-util/record-login-failure! (fn [_])
                  anvil-util/bcrypt-checkpw (fn [_ _] false)]
      (is (= [["mfa_method_add_failed" "Incorrect password"]]
             (map (fn [[_ _ data]] [(:event data) (:reason data)])
                  (recorded-events
                    #(try+
                       (users/add-mfa-method nil "wrong" {:type "totp" :id "m1"} false)
                       (is false "Expected the wrong password to be refused")
                       (catch :anvil/server-error _)))))))))

(deftest wrong-password-in-the-calls-made-before-a-2fa-login-is-recorded
  (with-redefs [user-util/get-user-props (fn [] {:table_id "users-table" :audit_logging true})
                user-util/table-get-from-email-check-enabled-and-validate (fn [& _] :user-row)
                user-util/get-in-user-row (fn [& _] nil)
                anvil-util/bcrypt-checkpw (fn [_ _] false)]
    (is (= ["Failed login: user@test.com (Incorrect password)"]
           (map second (recorded-events #(is (= [] (users/get-available-mfa-types {} " user@test.com " "wrong")))))))
    (is (= ["Failed login: user@test.com (Incorrect password)"]
           (map second (recorded-events
                         #(try+
                            (fido/begin-fido-assertion {} " user@test.com " "wrong")
                            (is false "Expected the wrong password to be refused")
                            (catch :anvil/server-error _))))))))

(deftest logout-is-recorded-for-session-and-remembered-logins
  (let [logout-events (fn [session-users]
                        (binding [rpc-util/*session-state* (atom {:users session-users})]
                          (with-redefs [user-util/get-user-props (fn [] {:table_id "users-table" :audit_logging true})
                                        users/get-remember-me-token-hash-from-cookie (fn [_] "token-hash")
                                        users/remove-remember-me-cookie (fn [_])
                                        users/remove-remember-me-token-hash (fn [_ _])
                                        user-util/table-get-row-by-id (fn [& _] {:email "session@test.com"})
                                        user-util/table-get-row-from-query (fn [& _] {:email "remembered@test.com"})
                                        user-util/get-in-user-row (fn [row k & _] (get row k))]
                            (map second (recorded-events #(users/logout {}))))))]
    (is (= ["Logout: session@test.com"] (logout-events {:logged-in-id "[users-table,1]"})))
    (is (= ["Logout: remembered@test.com"] (logout-events {})))))

(deftest failed-email-links-are-recorded
  (let [token-events (fn [token-type token-time]
                       (with-redefs [users/get-decrypted-token (fn [_] {:email "user@test.com" :token-app-id "app-1"
                                                                        :token-time (str token-time) :token-type token-type})
                                     user-util/get-user-props (fn [] {:table_id "users-table" :use_token true :audit_logging true})
                                     user-util/table-get-from-email-check-enabled-and-validate (fn [& _] :user-row)]
                         (map (fn [[_ _ data]] (:event data))
                              (recorded-events
                                #(is (nil? (users/do-login-with-token {:id "app-1"} {} (atom {}) "token" nil)))))))
        an-hour-ago (- (System/currentTimeMillis) (* 60 60 1000))]
    (is (= ["login_failed"] (token-events "login" an-hour-ago)))
    (is (= ["email_link_failed"] (token-events "pw-reset" an-hour-ago)))))
