use super::*;
use crate::config::{decrypt_aes256_gcm, parse_base64_aes256_gcm_key, SecretKey, SecretKeyring};

#[test]
fn decrypt_aes256_gcm_matches_node_crypto_fixture() {
    // Generated with Node's createCipheriv("aes-256-gcm", Buffer.alloc(32, 5), iv).
    let key = parse_base64_aes256_gcm_key("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=")
        .expect("base64 key parses");
    let plaintext = decrypt_aes256_gcm(
        "vDjK0A+Vv5bHlJ2a3A==",
        "AQIDBAUGBwgJCgsM",
        "b7D1umrvI8557NFvR9nJ/A==",
        &key,
        &[],
    )
    .expect("fixture decrypts");
    assert_eq!(plaintext, "ch-secret-123");
}

const FIXTURE_KEY: &str = "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=";
const OTHER_KEY: &str = "BgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgY=";

const V3_TAG: &str = "kDzWdYJ8UBBoQYMWpL9KSg==";
// The same password in the v2 envelope, bound to the org only.
const V2_CIPHERTEXT: &str = "v2.IGjfnBNl.1HbzraIYWPNUxiGCnA==";
const V2_IV: &str = "3gBID0+h49Y9q+SD";
const V2_TAG: &str = "s2cyY7uChmyKqIcJzE8m7Q==";

#[test]
fn secret_keyring_opens_a_v3_password_only_at_the_url_it_was_sealed_for() {
    let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
    let opened =
        keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(opened, Ok("ch-secret-123".to_owned()));
    let moved = keyring.open_clickhouse_password(
        "org_fixture",
        "https://attacker.example:8443",
        V3_CIPHERTEXT,
        V3_IV,
        V3_TAG,
    );
    assert_eq!(moved, Err("Decryption failed".to_owned()));
}

#[test]
fn secret_keyring_refuses_a_v3_password_moved_to_another_org() {
    let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
    let moved =
        keyring.open_clickhouse_password("org_other", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(moved, Err("Decryption failed".to_owned()));
}

#[test]
fn secret_keyring_opens_with_a_decrypt_only_key_after_rotation() {
    let rotated = SecretKeyring::parse(OTHER_KEY, Some(&format!(" {FIXTURE_KEY} ,")))
        .expect("keyring parses");
    let v3 =
        rotated.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(v3, Ok("ch-secret-123".to_owned()));
}

#[test]
fn secret_keyring_refuses_a_password_not_bound_to_its_url() {
    let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
    let v2 =
        keyring.open_clickhouse_password("org_fixture", CH_URL, V2_CIPHERTEXT, V2_IV, V2_TAG);
    let old = keyring.open_clickhouse_password(
        "org_fixture",
        CH_URL,
        "vDjK0A+Vv5bHlJ2a3A==",
        "AQIDBAUGBwgJCgsM",
        "b7D1umrvI8557NFvR9nJ/A==",
    );
    let unbound = Err("Stored value is not bound to its destination".to_owned());
    assert_eq!(v2, unbound);
    assert_eq!(old, unbound);
}

#[test]
fn secret_keyring_names_a_missing_key_and_rejects_a_malformed_one() {
    let other = SecretKeyring::parse(OTHER_KEY, None).expect("keyring parses");
    let missing =
        other.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(
        missing,
        Err("Sealed with a key this deployment does not hold".to_owned())
    );
    assert!(SecretKeyring::parse(FIXTURE_KEY, Some("not-a-key")).is_err());
}

// FIXTURE_KEY's slot keys, as `clickHousePasswordSlotKeys` in packages/infra derives them.
// Pinned the same in packages/backend/src/platform/secret-slot-keys-parity.test.ts.
const FIXTURE_SLOT_KEYS: &str = "IGjfnBNl:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=";

fn slot_keys_of(master: &str) -> String {
    let key = SecretKey::new(parse_base64_aes256_gcm_key(master).expect("fixture key"))
        .expect("fixture derives");
    format!("{}:{}", key.id, STANDARD.encode(key.clickhouse_password_subkey))
}

#[test]
fn secret_keyring_slot_keys_match_the_pinned_derivation() {
    assert_eq!(slot_keys_of(FIXTURE_KEY), FIXTURE_SLOT_KEYS);
}

#[test]
fn secret_keyring_slot_keys_open_v3_and_refuse_an_unbound_v2() {
    let keyring = SecretKeyring::parse_slot_keys(FIXTURE_SLOT_KEYS).expect("slot keys parse");
    // Slot keys refuse an unbound v2 value exactly as the master key does (#2804).
    let v2 = keyring.open_clickhouse_password("org_fixture", CH_URL, V2_CIPHERTEXT, V2_IV, V2_TAG);
    assert_eq!(
        v2,
        Err("Stored value is not bound to its destination".to_owned())
    );
    let v3 = keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(v3, Ok("ch-secret-123".to_owned()));
    let moved = keyring.open_clickhouse_password(
        "org_fixture",
        "https://attacker.example:8443",
        V3_CIPHERTEXT,
        V3_IV,
        V3_TAG,
    );
    assert_eq!(moved, Err("Decryption failed".to_owned()));
    let other_org =
        keyring.open_clickhouse_password("org_other", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(other_org, Err("Decryption failed".to_owned()));
}

#[test]
fn secret_keyring_slot_keys_open_with_a_decrypt_only_entry_after_rotation() {
    let rotated = format!(" {} , {FIXTURE_SLOT_KEYS} ,", slot_keys_of(OTHER_KEY));
    let keyring = SecretKeyring::parse_slot_keys(&rotated).expect("slot keys parse");
    let v3 = keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
    assert_eq!(v3, Ok("ch-secret-123".to_owned()));
}

#[test]
fn secret_keyring_slot_keys_refuse_a_wrong_key_id_or_subkey() {
    let wrong_id = SecretKeyring::parse_slot_keys(&FIXTURE_SLOT_KEYS.replace("IGjfnBNl", "AAAAAAAA"))
        .expect("slot keys parse");
    assert_eq!(
        wrong_id.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG),
        Err("Sealed with a key this deployment does not hold".to_owned())
    );
    // The fixture's keyId with another master's subkey: a mislabelled key does not open.
    let other_subkey = slot_keys_of(OTHER_KEY);
    let (_, subkey) = other_subkey.split_once(':').expect("id:subkey");
    let mislabelled =
        SecretKeyring::parse_slot_keys(&format!("IGjfnBNl:{subkey}")).expect("slot keys parse");
    assert_eq!(
        mislabelled.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG),
        Err("Decryption failed".to_owned())
    );
}

#[test]
fn secret_keyring_slot_keys_reject_malformed_values() {
    for raw in [
        "",
        " , ",
        "IGjfnBNl",
        "IGjfnBNl:not-base64!",
        "IGjfnBNl:AAAA",
        "short:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=",
        "IGjfnBNl:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=,garbage",
        FIXTURE_KEY,
    ] {
        let parsed = SecretKeyring::parse_slot_keys(raw);
        assert!(parsed.is_err(), "{raw:?} should not parse");
    }
}

#[test]
fn secret_keyring_prefers_slot_keys_and_falls_back_to_master_keys() {
    // Slot keys win: an unusable master beside them is never read.
    let from_slot_keys =
        SecretKeyring::from_env_values(Some(FIXTURE_SLOT_KEYS), Some("not-a-key"), None)
            .expect("slot keys used");
    assert!(from_slot_keys
        .open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG)
        .is_ok());
    // Blank slot keys fall back to the master key, as on a self-hosted deploy.
    let from_master = SecretKeyring::from_env_values(Some("  "), Some(FIXTURE_KEY), None)
        .expect("master key used");
    assert!(from_master
        .open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG)
        .is_ok());
    assert!(SecretKeyring::from_env_values(None, None, None).is_err());
    assert!(SecretKeyring::from_env_values(Some("IGjfnBNl:bad"), Some(FIXTURE_KEY), None).is_err());
}
