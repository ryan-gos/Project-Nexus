# Project Nexus — Contract Schema Templates and Validation Rules

> These are authoring templates and semantic rules, not finalized endpoint payloads or a mandated schema dialect.

## 1. Schema artifact metadata

Every machine-readable schema should identify:
- stable schema/contract ID;
- semantic version;
- owning system;
- lifecycle status (draft, active, deprecated, retired);
- compatibility range;
- description and security classification;
- source specification and requirement IDs;
- examples and conformance tests.

## 2. Field definition requirements

For each field document name, type, required/optional status, nullability, constraints, default semantics, sensitivity, mutability, provenance and compatibility behavior. Distinguish missing from null and empty. Avoid ambiguous untyped maps for security-sensitive inputs.

## 3. Identifier and timestamp rules

Use opaque stable identifiers with documented scope. Correlation IDs are distinct from entity IDs. Timestamps specify timezone/encoding and clock assumptions. Ordering uses explicit sequence/version where correctness depends on it; timestamps alone are insufficient.

## 4. Error schema requirements

Errors have stable machine-readable code, category, retryability, safe message and correlation ID. Field errors identify invalid paths without echoing secrets. Provider/runtime raw errors are mapped to canonical categories and retained only in protected diagnostics when justified.

## 5. State machine schema requirements

Every stateful entity documents:
- allowed states;
- allowed transitions and actor;
- guards/preconditions;
- side effects;
- terminal states;
- timeout/recovery transitions;
- version/concurrency semantics;
- audit events.

Unknown states fail safely and are not interpreted as successful terminal states.

## 6. Compatibility rules

Optional additive fields are preferred. Enum expansion requires consumers to handle unknown values safely. Required-field additions, semantic changes, type changes and removal are breaking unless a compatibility layer proves otherwise. Schema validation must include old/new consumer-provider combinations.

## 7. Example authoring pattern

The following pseudostructure is illustrative and must be converted into the repository's selected schema dialect only after ADR approval:

```yaml
contract:
  id: system.resource.operation
  version: 1.0.0
  owner: owning-system
  status: draft
  compatibility:
    minimum_consumer: 1.0.0
    maximum_consumer: 1.x
  security:
    classification: internal
    authorization: required
  fields:
    resource_id:
      type: opaque_identifier
      required: true
      nullable: false
    expected_version:
      type: integer
      required: true
      nullable: false
  semantics:
    idempotency: required
    timeout: bounded
    unknown_outcome: reconcile
```

## 8. Validation pipeline

Schema authoring → syntax validation → semantic lint → compatibility diff → example validation → contract tests → security review → owner approval → versioned publication. CI rejects invalid schemas, missing ownership, undocumented breaking changes and unresolved required compatibility checks.

## 9. Test vectors

Include valid minimal, valid maximal, missing required, null, empty, wrong type, boundary values, oversized input, unknown enum, unknown optional field, incompatible version, malformed identifier and sensitive-field redaction cases.

## 10. Repository organization guidance

Place API schemas, event schemas, adapter contracts and persisted data schemas in separately named directories under a future contracts root. Each artifact must link back to the human-readable specification and requirement IDs. The exact directory layout is an ADR unless already established by repository convention.
