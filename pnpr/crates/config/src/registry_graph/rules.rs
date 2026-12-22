use super::super::{
    PackagePattern,
    PackageRules,
};
use pnpr_policy::RuleTable;

/// Claim `patterns` without granting access. The server applies stored grants separately.
pub(super) fn claimed(patterns: impl IntoIterator<Item = PackagePattern>) -> PackageRules {
    PackageRules::from_table(RuleTable::of_grants(patterns.into_iter().collect(), Vec::new()))
}
