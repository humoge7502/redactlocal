// Single source of truth for the versions stamped into verification reports.
//
// The engine version tracks the redaction engine's behaviour; the policy version
// tracks the redaction *policy* (which channels are sanitised by default). Both
// are recorded in every report so a report can never be silently reinterpreted
// against a different engine or policy.

export const ENGINE_VERSION = '0.2.0';
export const POLICY_VERSION = 'policy-2024.1';
