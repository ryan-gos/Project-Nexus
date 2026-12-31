# Project Nexus — Extension Lifecycle and Trust Specification

## 1. Extension manifest

Manifest declares extensionId, publisher identity, version, Nexus API range, entry points, dependencies, capabilities, permissions, resource limits, data handling, network origins, update channel and integrity metadata. Unknown privileged fields are rejected.

## 2. Lifecycle

DISCOVERED → VALIDATING → INSTALL_PENDING → INSTALLED_DISABLED → PERMISSION_REVIEW → ENABLED → UPDATING or DISABLING → DISABLED → UNINSTALLED. Exceptional states include QUARANTINED, INCOMPATIBLE and FAILED. Installation does not imply permission grant or activation.

## 3. Validation

Verify manifest schema, package integrity, publisher/trust status, dependency constraints, API compatibility, declared capabilities and resource policy. Detect dependency cycles and conflicting extension IDs. Reproducible/integrity metadata is retained for audit.

## 4. Permissions

Permissions are granular, purpose-bound and revocable. Separate filesystem read/write, network origins, tool registration, workspace access, notifications and privileged operations. Explain scope before grant. Extensions cannot grant permissions to themselves or other extensions. Backend Policy Engine remains authoritative.

## 5. Isolation and execution

Run extensions in the narrowest available sandbox. Apply CPU/memory/time/output limits. Broker access to host resources through explicit APIs. Treat extension output as untrusted. A crash or timeout must not crash core Nexus. Unsupported sandbox capability is surfaced as a deployment limitation.

## 6. Updates and rollback

Updates create immutable versions. Review manifest/permission diffs before activation. Validate compatibility and package integrity, then stage update. Preserve prior package/config for rollback where safe. Permission expansion requires renewed approval. Data migrations are versioned and reversible or forward-fix documented.

## 7. Revocation and incident handling

Disable new invocations immediately on revocation/quarantine. Terminate active execution where supported, revoke tokens and record unresolved side effects. Preserve minimal evidence. Re-enable requires explicit clearance.

## 8. Acceptance criteria

Malformed manifest; package tampering; publisher change; incompatible API; dependency cycle; permission expansion; revoked grant during execution; sandbox escape attempt; resource exhaustion; update rollback and extension crash isolation.
