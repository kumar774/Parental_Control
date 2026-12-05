import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './index';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ObjectGuarantee {
  type: 'table' | 'column' | 'index' | 'constraint' | 'function' | 'function_security' | 'trigger' | 'table_privilege';
  table?: string;
  name?: string;
  isNullable?: 'YES' | 'NO';
  securityDefiner?: boolean;
  owner?: string;
  argumentsSignature?: string;
  executeRole?: string;
  disallowedExecuteRole?: string;
  role?: string;
  privilege?: string;
  disallowedPrivilege?: string;
  definitionIncludes?: string[];
  retiredIn?: string;
}

export const MIGRATION_GUARANTEES: Record<string, ObjectGuarantee[]> = {
  '0000_fast_yellow_claw.sql': [
    { type: 'table', name: 'admin_audit_archive_verifications' },
    { type: 'table', name: 'admin_auth_audit_logs' },
    { type: 'table', name: 'admin_identifier_rate_limits' },
    { type: 'table', name: 'admin_mfa' },
    { type: 'table', name: 'admin_mfa_challenges' },
    { type: 'table', name: 'admin_password_resets' },
    { type: 'table', name: 'admin_recovery_codes' },
    { type: 'table', name: 'admin_sessions' },
    { type: 'table', name: 'admin_users' },
    { type: 'column', table: 'admin_users', name: 'email' },
    { type: 'column', table: 'admin_users', name: 'password_hash' },
    { type: 'column', table: 'admin_sessions', name: 'session_token_hash' },
    { type: 'column', table: 'admin_sessions', name: 'csrf_token_hash' },
    { type: 'index', table: 'admin_audit_archive_verifications', name: 'idx_audit_verifications_status' },
    { type: 'index', table: 'admin_identifier_rate_limits', name: 'idx_admin_rate_limits_cooldown' },
    { type: 'index', table: 'admin_mfa_challenges', name: 'idx_admin_mfa_challenges_token' },
    { type: 'index', table: 'admin_mfa_challenges', name: 'idx_admin_mfa_challenges_admin_active' },
    { type: 'index', table: 'admin_password_resets', name: 'idx_admin_password_resets_token' },
    { type: 'index', table: 'admin_recovery_codes', name: 'idx_admin_recovery_codes_lookup' },
    { type: 'index', table: 'admin_sessions', name: 'idx_admin_sessions_token_hash' },
    { type: 'index', table: 'admin_sessions', name: 'idx_admin_sessions_admin_active' },
    { type: 'index', table: 'admin_users', name: 'idx_admin_users_email' },
    { type: 'index', table: 'admin_users', name: 'idx_admin_users_username' },
    { type: 'constraint', table: 'admin_mfa', name: 'admin_mfa_admin_id_unique' },
    { type: 'constraint', table: 'admin_mfa_challenges', name: 'admin_mfa_challenges_challenge_token_hash_unique' },
    { type: 'constraint', table: 'admin_password_resets', name: 'admin_password_resets_token_hash_unique' },
    { type: 'constraint', table: 'admin_recovery_codes', name: 'admin_recovery_codes_code_hash_unique' },
    { type: 'constraint', table: 'admin_sessions', name: 'admin_sessions_session_token_hash_unique' },
    { type: 'constraint', table: 'admin_users', name: 'admin_users_email_unique' },
    { type: 'constraint', table: 'admin_users', name: 'admin_users_username_unique' },
  ],
  '0001_audit_prune_function.sql': [
    { type: 'function', name: 'prune_archived_audit_logs', argumentsSignature: 'uuid, uuid[], text, text' },
    {
      type: 'function_security',
      name: 'prune_archived_audit_logs',
      argumentsSignature: 'uuid, uuid[], text, text',
      securityDefiner: true,
      owner: 'parental_audit_pruner',
      executeRole: 'parental_audit_archive',
      disallowedExecuteRole: 'parental_admin',
    },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_audit_pruner', privilege: 'DELETE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'UPDATE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'TRUNCATE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_audit_archive', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'admin_audit_archive_verifications', role: 'parental_audit_pruner', privilege: 'UPDATE' },
    { type: 'table_privilege', table: 'admin_audit_archive_verifications', role: 'parental_audit_attestation', privilege: 'INSERT' },
    { type: 'table_privilege', table: 'admin_audit_archive_verifications', role: 'parental_admin', disallowedPrivilege: 'SELECT' },
  ],
  '0002_admin_dashboard_hybrid.sql': [
    { type: 'table', name: 'users' },
    { type: 'table', name: 'child_devices' },
    { type: 'table', name: 'admin_control_audit_logs' },
    { type: 'index', table: 'users', name: 'idx_users_status_created' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_parent' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_last_seen' },
    { type: 'index', table: 'admin_control_audit_logs', name: 'idx_admin_control_audit_created' },
    { type: 'index', table: 'admin_control_audit_logs', name: 'idx_admin_control_audit_target' },
    { type: 'constraint', table: 'users', name: 'users_email_unique' },
    { type: 'constraint', table: 'users', name: 'users_status_check' },
    { type: 'constraint', table: 'child_devices', name: 'child_devices_battery_pct_check' },
    { type: 'constraint', table: 'child_devices', name: 'child_devices_avatar_check' },
  ],
  '0003_admin_control_audit_severity.sql': [
    { type: 'column', table: 'admin_control_audit_logs', name: 'severity' },
    { type: 'constraint', table: 'admin_control_audit_logs', name: 'admin_control_audit_severity_check' },
    { type: 'index', table: 'admin_control_audit_logs', name: 'idx_admin_control_audit_severity_created' },
    { type: 'table_privilege', table: 'admin_control_audit_logs', role: 'parental_admin', disallowedPrivilege: 'UPDATE' },
    { type: 'table_privilege', table: 'admin_control_audit_logs', role: 'parental_admin', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'admin_control_audit_logs', role: 'parental_admin', disallowedPrivilege: 'TRUNCATE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'UPDATE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'admin_auth_audit_logs', role: 'parental_admin', disallowedPrivilege: 'TRUNCATE' },
    { type: 'table_privilege', table: 'users', role: 'parental_admin', disallowedPrivilege: 'UPDATE' },
    { type: 'table_privilege', table: 'users', role: 'parental_admin', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'users', role: 'parental_admin', disallowedPrivilege: 'TRUNCATE' },
    { type: 'table_privilege', table: 'child_devices', role: 'parental_admin', disallowedPrivilege: 'UPDATE' },
    { type: 'table_privilege', table: 'child_devices', role: 'parental_admin', disallowedPrivilege: 'DELETE' },
    { type: 'table_privilege', table: 'child_devices', role: 'parental_admin', disallowedPrivilege: 'TRUNCATE' },
  ],
  '0004_parental_admin_user_status_update.sql': [
    { type: 'column', table: 'users', name: 'updated_at' },
    { type: 'table', name: 'parent_refresh_tokens' },
    { type: 'index', table: 'parent_refresh_tokens', name: 'idx_parent_refresh_tokens_hash', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'index', table: 'parent_refresh_tokens', name: 'idx_parent_refresh_tokens_parent' },
    { type: 'index', table: 'parent_refresh_tokens', name: 'idx_parent_refresh_tokens_expires' },
    { type: 'constraint', table: 'parent_refresh_tokens', name: 'parent_refresh_tokens_token_hash_unique' },
  ],
  '0005_protected_superadmin.sql': [
    { type: 'column', table: 'admin_users', name: 'is_protected' },
    { type: 'index', table: 'admin_users', name: 'idx_admin_users_single_protected' },
    { type: 'function', name: 'protect_superadmin_invariant', argumentsSignature: '' },
    { type: 'trigger', table: 'admin_users', name: 'trg_protect_superadmin' },
  ],
  '0006_parent_full_name.sql': [
    { type: 'column', table: 'users', name: 'full_name' },
  ],
  '0007_parent_verification_tokens.sql': [
    { type: 'table', name: 'parent_verification_tokens' },
    { type: 'index', table: 'parent_verification_tokens', name: 'idx_parent_verification_tokens_lookup' },
    { type: 'index', table: 'parent_verification_tokens', name: 'idx_parent_verification_tokens_parent' },
    { type: 'index', table: 'parent_verification_tokens', name: 'idx_parent_verification_tokens_expires' },
    { type: 'constraint', table: 'parent_verification_tokens', name: 'parent_verification_tokens_type_check', definitionIncludes: ['password_reset', 'email_verification'], retiredIn: '0028_add_password_reset_grant_type.sql' },
  ],
  '0008_system_smtp_settings.sql': [
    { type: 'table', name: 'system_smtp_settings' },
    { type: 'table', name: 'parent_rate_limits' },
    { type: 'column', table: 'users', name: 'email_verified' },
  ],
  '0009_pairing_and_app_settings.sql': [
    { type: 'table', name: 'system_app_settings' },
    { type: 'table', name: 'pairing_sessions' },
    { type: 'column', table: 'system_app_settings', name: 'google_auth_enabled' },
    { type: 'column', table: 'system_app_settings', name: 'child_app_download_url' },
    { type: 'column', table: 'pairing_sessions', name: 'pairing_code', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'qr_payload', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'expires_at', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'column', table: 'users', name: 'google_id' },
    { type: 'column', table: 'users', name: 'auth_provider' },
    { type: 'column', table: 'users', name: 'password_hash', isNullable: 'YES' },
    { type: 'index', table: 'pairing_sessions', name: 'idx_pairing_sessions_code', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'index', table: 'pairing_sessions', name: 'idx_pairing_sessions_parent' },
    { type: 'index', table: 'pairing_sessions', name: 'idx_pairing_sessions_expires', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'constraint', table: 'pairing_sessions', name: 'pairing_sessions_status_check' },
  ],
  '0010_pairing_security_and_consent.sql': [
    { type: 'table', name: 'parent_consents', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'parent_consents', name: 'parent_id', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'parent_consents', name: 'consent_type', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'parent_consents', name: 'policy_version', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'polling_token', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'issued_device_token', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'claimed_at' },
    { type: 'column', table: 'pairing_sessions', name: 'parent_id', isNullable: 'YES' },
    { type: 'index', table: 'parent_consents', name: 'idx_parent_consents_parent', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'index', table: 'pairing_sessions', name: 'idx_pairing_sessions_polling_token', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
  ],
  '0011_child_device_tokens_and_lifecycle.sql': [
    { type: 'table', name: 'child_device_tokens' },
    { type: 'column', table: 'child_device_tokens', name: 'device_id' },
    { type: 'column', table: 'child_device_tokens', name: 'parent_id' },
    { type: 'column', table: 'child_device_tokens', name: 'refresh_token_hash' },
    { type: 'column', table: 'child_device_tokens', name: 'current_jti' },
    { type: 'column', table: 'child_device_tokens', name: 'is_revoked' },
    { type: 'column', table: 'child_devices', name: 'is_unpaired' },
    { type: 'column', table: 'child_devices', name: 'unpaired_at' },
    { type: 'index', table: 'child_device_tokens', name: 'idx_child_device_tokens_device' },
    { type: 'index', table: 'child_device_tokens', name: 'idx_child_device_tokens_hash', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'index', table: 'child_device_tokens', name: 'idx_child_device_tokens_jti' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_unpaired' },
  ],
  '0012_mutual_enrollment.sql': [
    { type: 'index', table: 'child_devices', name: 'child_devices_active_installation' },
    { type: 'column', table: 'child_devices', name: 'setup_step' },
    { type: 'column', table: 'pairing_sessions', name: 'ack_hash', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
    { type: 'column', table: 'pairing_sessions', name: 'child_policy_version', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
    { type: 'column', table: 'system_app_settings', name: 'registration_enabled' },
    { type: 'column', table: 'system_app_settings', name: 'pairing_code_expiry_seconds', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
    { type: 'column', table: 'system_app_settings', name: 'parent_app_download_url' },
  ],
  '0013_enrollment_lifecycle_and_concurrency.sql': [
    { type: 'index', table: 'pairing_sessions', name: 'pairing_sessions_one_active_manual_code_per_parent', retiredIn: '0015_pairing_architecture_and_cleanup.sql' },
  ],
  '0014_permanent_binding_code_and_association.sql': [
    { type: 'column', table: 'users', name: 'binding_code', isNullable: 'NO' },
    { type: 'constraint', table: 'users', name: 'users_binding_code_unique' },
    { type: 'column', table: 'child_devices', name: 'binding_completed_at' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_binding_completed' },
  ],
  '0015_pairing_architecture_and_cleanup.sql': [
    { type: 'column', table: 'child_devices', name: 'android_device_id' },
    { type: 'index', table: 'pairing_sessions', name: 'pairing_sessions_one_active_pending_per_parent', retiredIn: '0016_complete_pairing_lifecycle_and_cleanup.sql' },
  ],
  '0016_complete_pairing_lifecycle_and_cleanup.sql': [
    { type: 'constraint', table: 'users', name: 'users_binding_code_format_check', definitionIncludes: ['^[0-9]{9}$'] },
    { type: 'index', table: 'pairing_sessions', name: 'pairing_sessions_one_active_per_parent' },
  ],
  '0017_child_device_restore_credentials.sql': [
    { type: 'table', name: 'child_device_restore_credentials', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'table', name: 'child_restore_challenges', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'child_device_id', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'parent_id', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'credential_id', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'public_key', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'device_brand', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'device_model', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_device_restore_credentials', name: 'android_device_id', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_restore_challenges', name: 'challenge', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'column', table: 'child_restore_challenges', name: 'purpose', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'index', table: 'child_device_restore_credentials', name: 'idx_child_restore_credentials_device_active', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'index', table: 'child_device_restore_credentials', name: 'idx_child_restore_credentials_user_handle', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'index', table: 'child_restore_challenges', name: 'idx_child_restore_challenges_expiry', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'table_privilege', table: 'child_device_restore_credentials', role: 'parental_admin', privilege: 'SELECT', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
    { type: 'table_privilege', table: 'child_restore_challenges', role: 'parental_admin', privilege: 'UPDATE', retiredIn: '0020_retire_webauthn_recovery_tables.sql' },
  ],
  '0018_child_token_pairing_session.sql': [
    { type: 'column', table: 'child_device_tokens', name: 'pairing_session_id', isNullable: 'YES' },
    { type: 'index', table: 'child_device_tokens', name: 'idx_child_device_tokens_pairing_session' },
  ],
  '0019_child_device_consent.sql': [
    { type: 'table', name: 'child_device_consents', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'child_device_consents', name: 'child_device_id', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'child_device_consents', name: 'policy_version', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'column', table: 'child_device_consents', name: 'consented_at', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'constraint', table: 'child_device_consents', name: 'child_device_consents_device_policy_unique', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'index', table: 'child_device_consents', name: 'idx_child_device_consents_device', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'table_privilege', table: 'child_device_consents', role: 'parental_admin', privilege: 'SELECT', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
    { type: 'table_privilege', table: 'child_device_consents', role: 'parental_admin', privilege: 'INSERT', retiredIn: '0023_consolidate_consents_and_token_cleanup.sql' },
  ],
  '0020_retire_webauthn_recovery_tables.sql': [],
  '0021_pairing_session_qr_claim.sql': [
    { type: 'column', table: 'pairing_sessions', name: 'qr_claim_hash', isNullable: 'YES' },
  ],
  '0022_child_device_details.sql': [
    { type: 'column', table: 'child_devices', name: 'device_brand', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'manufacturer', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'mac_address', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'mdm_type', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'channel', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'country_code', isNullable: 'YES' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_android_id' },
  ],
  '0023_consolidate_consents_and_token_cleanup.sql': [
    { type: 'table', name: 'consents' },
    { type: 'column', table: 'consents', name: 'subject_type', isNullable: 'NO' },
    { type: 'column', table: 'consents', name: 'parent_id', isNullable: 'YES' },
    { type: 'column', table: 'consents', name: 'child_device_id', isNullable: 'YES' },
    { type: 'column', table: 'consents', name: 'consent_type', isNullable: 'NO' },
    { type: 'column', table: 'consents', name: 'policy_version', isNullable: 'NO' },
    { type: 'column', table: 'consents', name: 'consented_at', isNullable: 'NO' },
    { type: 'index', table: 'consents', name: 'idx_consents_parent' },
    { type: 'index', table: 'consents', name: 'idx_consents_child_device' },
    { type: 'index', table: 'consents', name: 'consents_child_device_policy_unique' },
    { type: 'table_privilege', table: 'consents', role: 'parental_admin', privilege: 'SELECT' },
    { type: 'table_privilege', table: 'consents', role: 'parental_admin', privilege: 'INSERT' },
    { type: 'table_privilege', table: 'consents', role: 'parental_admin', privilege: 'DELETE' },
  ],
  '0024_child_widevine_id.sql': [
    { type: 'column', table: 'child_devices', name: 'widevine_id', isNullable: 'YES' },
    { type: 'index', table: 'child_devices', name: 'idx_child_devices_widevine_id' },
  ],
  '0025_parent_login_security_hardening.sql': [
    { type: 'column', table: 'users', name: 'password_login_locked_at', isNullable: 'YES' },
    { type: 'column', table: 'users', name: 'password_login_lock_reason', isNullable: 'YES' },
    { type: 'column', table: 'users', name: 'password_login_unlocked_at', isNullable: 'YES' },
    { type: 'index', table: 'parent_rate_limits', name: 'idx_parent_rate_limits_expires_at' },
  ],
  '0026_parent_login_security_state_machine.sql': [
    { type: 'table', name: 'parent_login_security_states', retiredIn: '0027_consolidate_parent_login_security.sql' },
    { type: 'table', name: 'parent_login_reservations', retiredIn: '0027_consolidate_parent_login_security.sql' },
    { type: 'column', table: 'parent_refresh_tokens', name: 'session_family_id', isNullable: 'YES' },
    { type: 'index', table: 'parent_login_security_states', name: 'idx_plss_retention_expires_at', retiredIn: '0027_consolidate_parent_login_security.sql' },
    { type: 'index', table: 'parent_login_reservations', name: 'idx_plr_expires_at', retiredIn: '0027_consolidate_parent_login_security.sql' },
  ],
  '0027_consolidate_parent_login_security.sql': [
    { type: 'column', table: 'parent_rate_limits', name: 'blocked_until', isNullable: 'NO' },
    { type: 'column', table: 'parent_rate_limits', name: 'last_failed_at', isNullable: 'YES' },
    { type: 'column', table: 'parent_rate_limits', name: 'state_generation', isNullable: 'YES' },
    { type: 'column', table: 'parent_rate_limits', name: 'record_type', isNullable: 'NO' },
    { type: 'column', table: 'parent_rate_limits', name: 'reservation_owner_key', isNullable: 'YES' },
    { type: 'column', table: 'parent_rate_limits', name: 'binding_fingerprint', isNullable: 'YES' },
    { type: 'index', table: 'parent_rate_limits', name: 'idx_parent_rate_limits_type_expires' },
    { type: 'index', table: 'parent_rate_limits', name: 'idx_parent_rate_limits_res_owner_exp' },
    { type: 'constraint', table: 'parent_rate_limits', name: 'parent_rate_limits_record_type_check' },
    { type: 'constraint', table: 'parent_rate_limits', name: 'parent_rate_limits_count_nonneg_check' },
    { type: 'constraint', table: 'parent_rate_limits', name: 'parent_rate_limits_reservation_owner_check' },
  ],
  '0028_add_password_reset_grant_type.sql': [
    {
      type: 'constraint',
      table: 'parent_verification_tokens',
      name: 'parent_verification_tokens_type_v2_check',
      definitionIncludes: ['password_reset', 'password_reset_grant', 'email_verification'],
    },
  ],
  '0029_child_setup_and_permissions.sql': [
    { type: 'column', table: 'child_devices', name: 'basic_setup_completed', isNullable: 'NO' },
    { type: 'column', table: 'child_devices', name: 'basic_setup_completed_at', isNullable: 'YES' },
    { type: 'column', table: 'child_devices', name: 'permission_skip_history', isNullable: 'NO' },
    { type: 'column', table: 'child_devices', name: 'permission_status_snapshot', isNullable: 'NO' },
    { type: 'column', table: 'child_devices', name: 'permission_reported_at', isNullable: 'YES' },
  ],
};

export async function checkObjectExists(client: any, obj: ObjectGuarantee): Promise<boolean> {
  try {
    if (obj.type === 'table') {
      const res = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1;`,
        [obj.name]
      );
      return res.rows.length > 0;
    }
    if (obj.type === 'column') {
      const res = await client.query(
        `SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2 LIMIT 1;`,
        [obj.table, obj.name]
      );
      if (res.rows.length === 0) return false;
      if (obj.isNullable && res.rows[0].is_nullable !== obj.isNullable) return false;
      return true;
    }
    if (obj.type === 'index') {
      const res = await client.query(
        `SELECT 1 FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1
           AND ($2::text IS NULL OR t.relname = $2)
           AND i.indisvalid = true LIMIT 1;`,
        [obj.name, obj.table || null]
      );
      return res.rows.length > 0;
    }
    if (obj.type === 'constraint') {
      const res = await client.query(
        `SELECT pg_get_constraintdef(con.oid) AS def FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND con.conname = $1
           AND ($2::text IS NULL OR c.relname = $2)
           AND con.convalidated = true LIMIT 1;`,
        [obj.name, obj.table || null]
      );
      if (res.rows.length === 0) return false;
      if (obj.definitionIncludes && obj.definitionIncludes.length > 0) {
        const def = String(res.rows[0].def || '').toLowerCase();
        return obj.definitionIncludes.every((token) => def.includes(token.toLowerCase()));
      }
      return true;
    }
    if (obj.type === 'trigger') {
      const tableExists = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1;`,
        [obj.table]
      );
      if (tableExists.rows.length === 0) return false;

      const res = await client.query(
        `SELECT 1 FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1 AND t.tgname = $2
           AND NOT t.tgisinternal AND t.tgenabled != 'D' LIMIT 1;`,
        [obj.table, obj.name]
      );
      return res.rows.length > 0;
    }
    if (obj.type === 'function' || obj.type === 'function_security') {
      const res = await client.query(
        `SELECT p.oid, p.prosecdef, pg_get_userbyid(p.proowner) as owner,
                oidvectortypes(p.proargtypes) as arg_types,
                pg_get_function_identity_arguments(p.oid) as ident_args
         FROM pg_proc p
         JOIN pg_namespace n ON p.pronamespace = n.oid
         WHERE n.nspname = 'public' AND p.proname = $1;`,
        [obj.name]
      );
      if (res.rows.length === 0) return false;

      let matchingRow = res.rows[0];
      if (obj.argumentsSignature !== undefined) {
        const match = res.rows.find(
          (r: any) => r.arg_types === obj.argumentsSignature || r.ident_args === obj.argumentsSignature
        );
        if (!match) return false;
        matchingRow = match;
      } else if (res.rows.length > 1) {
        // Ambiguous function overload without explicit signature: fail closed
        return false;
      }

      if (obj.securityDefiner !== undefined && matchingRow.prosecdef !== obj.securityDefiner) {
        return false;
      }

      if (obj.owner !== undefined) {
        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = $1 LIMIT 1;`,
          [obj.owner]
        );
        if (roleExists.rows.length === 0) {
          return false; // Fail closed: missing owner role
        }
        if (matchingRow.owner !== obj.owner) {
          return false;
        }
      }

      if (obj.executeRole !== undefined) {
        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = $1 LIMIT 1;`,
          [obj.executeRole]
        );
        if (roleExists.rows.length === 0) {
          return false; // Fail closed: missing role
        }
        const privRes = await client.query(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') as has_exec;`,
          [obj.executeRole, matchingRow.oid]
        );
        if (!privRes.rows[0]?.has_exec) return false;
      }

      if (obj.disallowedExecuteRole !== undefined) {
        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = $1 LIMIT 1;`,
          [obj.disallowedExecuteRole]
        );
        if (roleExists.rows.length === 0) {
          return false; // Fail closed: missing role
        }
        const privRes = await client.query(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') as has_exec;`,
          [obj.disallowedExecuteRole, matchingRow.oid]
        );
        if (privRes.rows[0]?.has_exec) return false;
      }

      return true;
    }
    if (obj.type === 'table_privilege') {
      if (!obj.role || !obj.table) return false;

      const tableExists = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1;`,
        [obj.table]
      );
      if (tableExists.rows.length === 0) return false;

      const roleExists = await client.query(
        `SELECT 1 FROM pg_roles WHERE rolname = $1 LIMIT 1;`,
        [obj.role]
      );
      if (roleExists.rows.length === 0) {
        return false; // Fail closed: missing privilege role
      }

      if (obj.privilege) {
        const res = await client.query(
          `SELECT has_table_privilege($1, $2, $3) as has_priv;`,
          [obj.role, `public.${obj.table}`, obj.privilege]
        );
        if (!res.rows[0]?.has_priv) return false;
      }

      if (obj.disallowedPrivilege) {
        const res = await client.query(
          `SELECT has_table_privilege($1, $2, $3) as has_priv;`,
          [obj.role, `public.${obj.table}`, obj.disallowedPrivilege]
        );
        if (res.rows[0]?.has_priv) return false;
      }

      return true;
    }
    return false;
  } catch (_e) {
    return false;
  }
}

export async function isMigrationRetiredSatisfied(
  client: any,
  retiringMigration: string,
  appliedSet: Set<string>
): Promise<boolean> {
  const authoritativeSuccessors: Record<string, string[]> = {
    '0015_pairing_architecture_and_cleanup.sql': [
      '0016_complete_pairing_lifecycle_and_cleanup.sql',
    ],
  };
  const acceptedRecords = [retiringMigration, ...(authoritativeSuccessors[retiringMigration] ?? [])];
  if (acceptedRecords.some((name) => appliedSet.has(name))) {
    return true;
  }
  try {
    const trackingCheck = await client.query(
      `SELECT name FROM public.schema_migrations WHERE name = ANY($1::text[]) LIMIT 1;`,
      [acceptedRecords]
    );
    if (trackingCheck.rows.length > 0) {
      appliedSet.add(trackingCheck.rows[0].name);
      return true;
    }
  } catch {
    // schema_migrations may not be queryable yet in rare bootstrap cases
  }

  return false;
}

export async function runMigrations(customClient?: any, options: { repairMissingQrClaimColumn?: boolean } = {}) {
  if (process.env.NODE_ENV === 'test') {
    const expectedRunId = process.env.AUTH001_TEST_DATABASE_RUN_ID;
    const verifiedRunId = (process as NodeJS.Process & { [key: symbol]: string | undefined })[
      Symbol.for('parental-control.real-postgres.preflight')
    ];
    if (!expectedRunId || verifiedRunId !== expectedRunId) {
      throw new Error('[Migration Runner] Test-mode migrations require a successful real-postgres safety preflight.');
    }
  }
  const client = customClient || await pool.connect();
  const appliedFiles: string[] = [];
  let testMigrationRoleChanged = false;
  try {
    if (process.env.NODE_ENV === 'test') {
      const expectedRunId = process.env.AUTH001_TEST_DATABASE_RUN_ID!;
      const expectedName = process.env.AUTH001_TEST_DATABASE_NAME!;
      const expectedPort = Number(process.env.AUTH001_TEST_DATABASE_PORT);
      const expectedRole = process.env.AUTH001_TEST_DATABASE_ROLE!;
      const migrationRole = process.env.AUTH001_TEST_MIGRATOR_ROLE!;
      const expectedOwner = process.env.AUTH001_TEST_DATABASE_OWNER!;
      const identity = await client.query(`
        SELECT current_database() AS database_name,
               current_user AS role_name,
               inet_server_port() AS port,
               (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS database_owner,
               (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()) AS database_comment
      `);
      const target = identity.rows[0];
      if (target?.database_name !== expectedName || target?.role_name !== expectedRole
        || Number(target?.port) !== expectedPort || target?.database_owner !== expectedOwner
        || target?.database_comment !== `codex-test-run:${expectedRunId}`) {
        throw new Error('[Migration Runner] Runtime test database identity does not match the verified disposable target.');
      }
      const protectedDb = await client.query(`
        SELECT datname FROM pg_database
        WHERE lower(datname) = ANY($1::text[])
          AND has_database_privilege(current_user, datname, 'CONNECT')
        LIMIT 1
      `, [['parental_control_db', 'parental_control_admin_db', 'parental_control_prod_db', 'postgres', 'template0', 'template1']]);
      if (protectedDb.rows.length) throw new Error('[Migration Runner] Test role can connect to a protected database.');

      if (expectedRole !== migrationRole) {
        const schemaRes = await client.query(`
          SELECT pg_get_userbyid(nspowner) AS owner
          FROM pg_namespace WHERE nspname = 'public'
        `);
        const schemaOwner = schemaRes.rows[0]?.owner;
        if (schemaOwner !== migrationRole
          && schemaOwner !== 'pg_database_owner'
          && schemaOwner !== expectedRole) {
          throw new Error('[Migration Runner] Public schema owner is outside the explicitly authorized test roles.');
        }

        const trackingTable = await client.query(`
          SELECT pg_get_userbyid(c.relowner) AS owner
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'schema_migrations' AND c.relkind = 'r'
        `);
        const trackingOwner = trackingTable.rows[0]?.owner;
        if (trackingOwner && trackingOwner !== migrationRole && trackingOwner !== expectedRole) {
          throw new Error('[Migration Runner] schema_migrations owner is outside the explicitly authorized test roles.');
        }
        const trackingSequence = await client.query(`
          SELECT pg_get_userbyid(c.relowner) AS owner
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'schema_migrations_id_seq' AND c.relkind = 'S'
        `);
        const sequenceOwner = trackingSequence.rows[0]?.owner;
        if (sequenceOwner && sequenceOwner !== migrationRole && sequenceOwner !== expectedRole) {
          throw new Error('[Migration Runner] schema_migrations sequence owner is outside the explicitly authorized test roles.');
        }

        if (schemaOwner !== migrationRole) {
          await client.query(`GRANT CREATE ON SCHEMA public TO "${migrationRole}"`);
        }
        if (trackingOwner && trackingOwner !== migrationRole) {
          await client.query(`ALTER TABLE public.schema_migrations OWNER TO "${migrationRole}"`);
        }
        if (sequenceOwner && sequenceOwner !== migrationRole) {
          await client.query(`ALTER SEQUENCE public.schema_migrations_id_seq OWNER TO "${migrationRole}"`);
        }
        if (schemaOwner !== migrationRole) {
          await client.query(`ALTER SCHEMA public OWNER TO "${migrationRole}"`);
        }
        await client.query(`SET ROLE "${migrationRole}"`);
        testMigrationRoleChanged = true;
      }
    }

    const metaRes = await client.query('SELECT current_database(), current_user, version();');
    const { current_database, current_user } = metaRes.rows[0];

    console.log(`[Migration Runner] Connected to database: '${current_database}' as user: '${current_user}'`);

    // Ensure migration tracking table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL
      );
    `);

    // Grant permissions on schema_migrations if role exists
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_admin') THEN
          GRANT SELECT, INSERT, UPDATE ON TABLE public.schema_migrations TO parental_admin;
          GRANT USAGE, SELECT ON SEQUENCE public.schema_migrations_id_seq TO parental_admin;
        END IF;
      END $$;
    `);

    const appliedRes = await client.query('SELECT name FROM public.schema_migrations;');
    const appliedSet = new Set<string>(appliedRes.rows.map((r: { name: string }) => r.name));

    // Baseline detection: strictly verify EVERY guaranteed schema object for each migration.
    // Never mark a migration as applied if it is missing guaranteed objects.
    // If a migration is partially present, fail closed with a clear FATAL error.
    for (const [scriptName, guarantees] of Object.entries(MIGRATION_GUARANTEES)) {
      const recordedApplied = appliedSet.has(scriptName);

      let passedCount = 0;
      const missingObjects: string[] = [];

      for (const guarantee of guarantees) {
        const exists = await checkObjectExists(client, guarantee);
        if (exists) {
          passedCount++;
        } else if (guarantee.retiredIn && await isMigrationRetiredSatisfied(client, guarantee.retiredIn, appliedSet)) {
          // Object was intentionally retired or superseded by a subsequent applied migration
          passedCount++;
        } else {
          missingObjects.push(`${guarantee.type} ${guarantee.table ? guarantee.table + '.' : ''}${guarantee.name || guarantee.role || ''}`);
        }
      }

      // The 0021 additive migration may be recorded in an older local database
      // although its column is missing. Only an explicit migrator invocation may
      // repair this exact absent column; all other drift still fails closed.
      if (scriptName === '0021_pairing_session_qr_claim.sql' && recordedApplied && passedCount === 0
        && options.repairMissingQrClaimColumn) {
        const catalog = await client.query(
          "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pairing_sessions' AND column_name = 'qr_claim_hash'"
        );
        if (catalog.rows.length === 0) {
          const repairSql = fs.readFileSync(path.resolve(__dirname, '../../drizzle', scriptName), 'utf8');
          await client.query('BEGIN');
          try {
            await client.query(repairSql);
            const guarantee = guarantees[0];
            if (!guarantee || !(await checkObjectExists(client, guarantee))) {
              throw new Error('[Migration Runner] QR claim column repair verification failed.');
            }
            await client.query('COMMIT');
            console.log('[Migration Runner] Repaired missing 0021 QR claim column; existing migration record preserved.');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
          continue;
        }
      }

      const partialNameMatches: string[] = [];
      if (passedCount === 0) {
        for (const guarantee of guarantees) {
          if (guarantee.type === 'function' || guarantee.type === 'function_security') {
            const fnCheck = await client.query(
              `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1;`,
              [guarantee.name]
            );
            if (fnCheck.rows.length > 0) {
              partialNameMatches.push(`function public.${guarantee.name} (wrong signature or security properties)`);
            }
          }
          if (guarantee.type === 'constraint' && guarantee.name) {
            const conCheck = await client.query(
              `SELECT c.relname FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND con.conname = $1 LIMIT 1;`,
              [guarantee.name]
            );
            if (conCheck.rows.length > 0) {
              partialNameMatches.push(`constraint ${guarantee.name} (attached to wrong table ${conCheck.rows[0].relname})`);
            }
          }
        }
      }

      if (passedCount === guarantees.length && guarantees.length > 0) {
        if (scriptName === '0027_consolidate_parent_login_security.sql') {
          const leftover = await client.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public'
               AND table_name IN ('parent_login_security_states', 'parent_login_reservations');`
          );
          if (leftover.rows.length > 0) {
            const names = leftover.rows.map((r: any) => r.table_name).join(', ');
            throw new Error(
              `[Migration Runner FATAL] Retired tables still present after ${scriptName}: ${names}.`
            );
          }
        }
        if (recordedApplied) continue;
        // All guaranteed schema objects are present in the database.
        // Record as legitimately baselined in schema_migrations.
        await client.query(
          `INSERT INTO public.schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING;`,
          [scriptName]
        );
        appliedSet.add(scriptName);
      } else if (guarantees.length === 0 && recordedApplied) {
        if (scriptName === '0020_retire_webauthn_recovery_tables.sql') {
          const leftover = await client.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public'
               AND table_name IN ('child_restore_challenges', 'child_device_restore_credentials');`
          );
          if (leftover.rows.length > 0) {
            const names = leftover.rows.map((r: any) => r.table_name).join(', ');
            throw new Error(
              `[Migration Runner FATAL] Retired tables still present after ${scriptName}: ${names}.`
            );
          }
        }
        continue;
      } else if (recordedApplied || (passedCount > 0 && passedCount < guarantees.length) || partialNameMatches.length > 0) {
        // Incomplete / partial migration state detected!
        // Never mark as completed; fail closed.
        throw new Error(
          `[Migration Runner FATAL] ${recordedApplied ? 'Recorded migration schema drift' : 'Incomplete schema detected'} for ${scriptName}: ` +
          `${passedCount}/${guarantees.length} guaranteed schema objects exist. ` +
          `Missing: ${missingObjects.join(', ')}. ` +
          (partialNameMatches.length > 0 ? `Partial catalog conflicts: ${partialNameMatches.join(', ')}. ` : '') +
          `Database migration cannot proceed safely with partially applied schema.`
        );
      }
      // If passedCount === 0: the migration has not been applied yet; runner will execute it from SQL file below.
    }

    // Find all versioned SQL files in drizzle directory
    const drizzleDir = path.resolve(__dirname, '../../drizzle');
    const files = fs
      .readdirSync(drizzleDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();

    console.log(`[Migration Runner] Discovered ${files.length} versioned migration scripts.`);

    let appliedCount = 0;
    for (const file of files) {
      if (appliedSet.has(file)) {
        continue;
      }

      console.log(`[Migration Runner] Applying migration: ${file}...`);
      const filePath = path.join(drizzleDir, file);
      const sql = fs.readFileSync(filePath, 'utf8');

      await client.query('BEGIN');
      try {
        if (file === '0027_consolidate_parent_login_security.sql') {
          // Pre-migration compatibility: deduplicate multi-HMAC rows per parent_id so 0027 INSERT...ON CONFLICT never updates a target row twice
          await client.query(`
            DO $$
            BEGIN
              IF to_regclass('public.parent_login_security_states') IS NOT NULL THEN
                WITH ranked AS (
                  SELECT
                    email_hmac,
                    ROW_NUMBER() OVER (
                      PARTITION BY parent_id
                      ORDER BY (terminal_locked_at IS NOT NULL) DESC, blocked_until DESC, failed_attempts DESC, reset_generation DESC, email_hmac ASC
                    ) AS rn,
                    MAX(failed_attempts) OVER (PARTITION BY parent_id) AS max_failed_attempts,
                    MAX(last_failed_at) OVER (PARTITION BY parent_id) AS max_last_failed_at,
                    MAX(blocked_until) OVER (PARTITION BY parent_id) AS max_blocked_until,
                    MAX(retention_expires_at) OVER (PARTITION BY parent_id) AS max_retention_expires_at,
                    MAX(terminal_locked_at) OVER (PARTITION BY parent_id) AS max_terminal_locked_at,
                    MAX(terminal_lock_reason) OVER (PARTITION BY parent_id) AS any_lock_reason,
                    MAX(reset_generation) OVER (PARTITION BY parent_id) AS max_reset_generation
                  FROM parent_login_security_states
                  WHERE parent_id IS NOT NULL
                )
                UPDATE parent_login_security_states s
                SET
                  failed_attempts = r.max_failed_attempts,
                  last_failed_at = r.max_last_failed_at,
                  blocked_until = r.max_blocked_until,
                  retention_expires_at = r.max_retention_expires_at,
                  terminal_locked_at = r.max_terminal_locked_at,
                  terminal_lock_reason = COALESCE(s.terminal_lock_reason, r.any_lock_reason),
                  reset_generation = r.max_reset_generation
                FROM ranked r
                WHERE s.email_hmac = r.email_hmac AND r.rn = 1;

                WITH ranked_del AS (
                  SELECT
                    email_hmac,
                    ROW_NUMBER() OVER (
                      PARTITION BY parent_id
                      ORDER BY (terminal_locked_at IS NOT NULL) DESC, blocked_until DESC, failed_attempts DESC, reset_generation DESC, email_hmac ASC
                    ) AS rn
                  FROM parent_login_security_states
                  WHERE parent_id IS NOT NULL
                )
                DELETE FROM parent_login_security_states s
                USING ranked_del r
                WHERE s.email_hmac = r.email_hmac AND r.rn > 1;
              END IF;
            END $$;
          `);
        }
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1);', [file]);
        await client.query('COMMIT');
        console.log(`[Migration Runner] Successfully applied: ${file}`);
        appliedCount++;
        appliedFiles.push(file);
      } catch (err: any) {
        await client.query('ROLLBACK');
        console.error(`[Migration Runner] Failed to apply ${file}:`, err.message);
        throw err;
      }
    }

    if (appliedCount === 0) {
      console.log('[Migration Runner] Database is already up to date. Zero migrations required.');
    } else {
      console.log(`[Migration Runner] Complete: ${appliedCount} migration(s) applied successfully.`);
    }

    return { appliedCount, appliedFiles };
  } finally {
    if (testMigrationRoleChanged) await client.query('RESET ROLE');
    if (!customClient) {
      client.release();
    }
  }
}

// Allow direct execution: `tsx src/db/migrate.ts`
if (process.argv[1] && process.argv[1].endsWith('migrate.ts')) {
  runMigrations(undefined, { repairMissingQrClaimColumn: process.argv.includes('--repair-missing-qr-claim-column') })
    .then(async ({ appliedCount }) => {
      console.log(`[Migration Runner] Finished successfully (${appliedCount} applied).`);
      await pool.end().catch(() => {});
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[Migration Runner] Unhandled error during migration:', err);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}
