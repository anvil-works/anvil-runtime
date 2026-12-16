(ns anvil.dispatcher.native-rpc-handlers.users.audit
  (:require [anvil.dispatcher.native-rpc-handlers.users.util :as user-util]
            [anvil.dispatcher.native-rpc-handlers.util :as rpc-util]
            [anvil.runtime.app-log :as app-log]
            [clojure.string :as str]
            [clojure.tools.logging :as log]
            [slingshot.slingshot :refer [throw+ try+]]))

(def ^:private descriptions
  {"login"                    "Login"
   "login_failed"             "Failed login"
   "mfa_required"             "Password accepted, 2-factor authentication required"
   "logout"                   "Logout"
   "signup"                   "Signup"
   "login_link_requested"     "Login link email requested"
   "email_link_failed"        "Failed email link"
   "password_reset_requested" "Password reset email requested"
   "password_reset"           "Password reset by email link"
   "password_changed"         "Password changed"
   "password_change_failed"   "Failed password change"
   "mfa_reset_requested"      "2-factor authentication reset email requested"
   "mfa_method_added"         "2-factor authentication method added"
   "mfa_methods_replaced"     "2-factor authentication methods replaced"
   "mfa_method_add_failed"    "Failed to add 2-factor authentication method"})

(def ^:private MAX-VALUE-LENGTH 320)

;; Values such as the email on a failed login come straight from the caller. The log DB's JSON
;; column rejects NUL characters and unpaired surrogates, and truncating can split a pair.
;; Other control characters go too, so that a line break cannot forge a second log line.
(defn- sanitised [value]
  (if (string? value)
    (let [value (str/replace value #"\p{Cc}" "")]
      (-> (subs value 0 (min MAX-VALUE-LENGTH (count value)))
          (str/replace #"\p{Cs}" "")))
    value))

(defn enabled? [{:keys [audit_logging] :as _user-props}]
  (try
    (boolean (and audit_logging
                  (user-util/audit-logging-allowed? rpc-util/*session-state* rpc-util/*app-id*)))
    (catch Exception e
      (log/warn e "Failed to check whether Users service audit logging is allowed")
      false)))

;; Must never throw: the authentication action has already happened or been refused, and a
;; logging failure must not change its outcome.
(defn record-event! [user-props event email & [data]]
  (try
    (when (enabled? user-props)
      (let [{:keys [email reason] :as event-data} (update-vals (merge {:event event :email (some-> email str)} data)
                                                               sanitised)]
        (app-log/record-event! rpc-util/*session-state* rpc-util/*trace-id* "users_audit"
                               (str (descriptions event)
                                    (when email (str ": " email))
                                    (when reason (str " (" reason ")")))
                               event-data)))
    (catch Exception e
      (log/warn e "Failed to record Users service audit event" event))))

(defn call-recording-failure [user-props event email f]
  (try+
    (f)
    (catch :anvil/server-error {reason :anvil/server-error}
      (record-event! user-props event email {:reason reason})
      (throw+))))

(defn call-recording-login-failure [user-props email f]
  (try+
    (f)
    (catch :anvil/server-error {reason :anvil/server-error, type :type}
      (if (= type "anvil.users.MFARequired")
        (record-event! user-props "mfa_required" email)
        (record-event! user-props "login_failed" email {:reason reason}))
      (throw+))))

(defn user-row-being-logged-out [{:keys [table_id] :as user-props} remember-me-token-hash]
  ;; Skipped unless audit logging is on, so other apps don't pay for the row lookup.
  (when (enabled? user-props)
    (try+
      (if-let [user-id (get-in @rpc-util/*session-state* [:users :logged-in-id])]
        (user-util/table-get-row-by-id table_id user-id)
        (when remember-me-token-hash
          (user-util/table-get-row-from-query table_id {"remembered_logins" [{"token_hash" remember-me-token-hash}]})))
      (catch Object e
        (log/warn "Failed to look up the user for a logout audit event:" e)
        nil))))
