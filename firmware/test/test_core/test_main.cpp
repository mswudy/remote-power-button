#include <unity.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "rpb/codec.h"
#include "rpb/constants.h"
#include "rpb/journal.h"
#include "rpb/protocol.h"
#include "rpb/settings.h"

namespace {

constexpr const char* kIdA = "12345678-1234-4123-8123-123456789abc";
constexpr const char* kIdB = "87654321-4321-4321-8321-cba987654321";

std::string makeId(int index) {
  char buffer[64] = {};
  std::snprintf(buffer, sizeof(buffer), "cmd-%04d-0000-4000-8000-%012d", index,
                index);
  return std::string(buffer);
}

std::string actionJson(const char* id, const char* action, long long exp) {
  return std::string("{\"v\":1,\"id\":\"") + id + "\",\"action\":\"" + action +
         "\",\"exp\":" + std::to_string(exp) + "}";
}

std::string configJson(const char* id, long long exp, int revision,
                       double rest, double press, int hold) {
  char buffer[320] = {};
  std::snprintf(buffer, sizeof(buffer),
                "{\"v\":1,\"id\":\"%s\",\"exp\":%lld,\"base_rev\":%d,"
                "\"rest_deg\":%.1f,\"press_deg\":%.1f,\"tap_hold_ms\":%d}",
                id, exp, revision, rest, press, hold);
  return std::string(buffer);
}

}  // namespace

void test_settings_validation() {
  rpb::Settings settings = rpb::defaultSettings();
  TEST_ASSERT_FALSE(settings.calibrated);
  TEST_ASSERT_TRUE(rpb::validateSettings(settings));
  TEST_ASSERT_EQUAL_UINT16(1500,
                           rpb::angleToPulseUs(900, settings));
  TEST_ASSERT_EQUAL_UINT16(500, rpb::angleToPulseUs(0, settings));
  TEST_ASSERT_EQUAL_UINT16(2500, rpb::angleToPulseUs(1800, settings));

  settings.restDeciDegrees = 901;
  TEST_ASSERT_FALSE(rpb::validateSettings(settings));
  settings.restDeciDegrees = 1005;
  settings.pressDeciDegrees = 1000;
  TEST_ASSERT_FALSE(rpb::validateSettings(settings));
  settings.pressDeciDegrees = 1200;
  settings.tapHoldMs = rpb::kMinTapHoldMs - 1;
  TEST_ASSERT_FALSE(rpb::validateSettings(settings));
  settings.tapHoldMs = 200;
  settings.pwmMinUs = 500;
  settings.pwmMaxUs = 900;
  TEST_ASSERT_FALSE(rpb::validateSettings(settings));
}

void test_settings_update_and_codec() {
  rpb::SettingsUpdate update;
  update.restDeciDegrees = 700;
  update.pressDeciDegrees = 760;
  update.tapHoldMs = 175;
  update.hasLongHold = true;
  update.longHoldMs = 6500;
  TEST_ASSERT_TRUE(rpb::validateUpdate(update, true));
  TEST_ASSERT_FALSE(rpb::validateUpdate(update, false));
  TEST_ASSERT_EQUAL(rpb::SettingsError::LongHoldUnsupported,
                    [&]() {
                      rpb::SettingsError error = rpb::SettingsError::None;
                      rpb::validateUpdate(update, false, &error);
                      return error;
                    }());

  rpb::Settings settings = rpb::defaultSettings();
  settings.calibrated = true;
  settings.revision = 7;
  settings.pwmMinUs = 600;
  settings.pwmMaxUs = 2400;
  TEST_ASSERT_TRUE(rpb::applyUpdate(settings, update));
  TEST_ASSERT_EQUAL_INT(700, settings.restDeciDegrees);
  TEST_ASSERT_EQUAL_UINT16(6500, settings.longHoldMs);

  std::uint8_t blob[rpb::kSettingsBlobSize] = {};
  std::size_t written = 0;
  TEST_ASSERT_TRUE(rpb::encodeSettings(settings, blob, sizeof(blob), written));
  TEST_ASSERT_EQUAL_UINT32(rpb::kSettingsBlobSize, written);
  rpb::Settings decoded = rpb::defaultSettings();
  TEST_ASSERT_TRUE(rpb::decodeSettings(blob, written, decoded));
  TEST_ASSERT_TRUE(decoded.calibrated);
  TEST_ASSERT_EQUAL_UINT32(7, decoded.revision);
  TEST_ASSERT_EQUAL_INT(760, decoded.pressDeciDegrees);
  TEST_ASSERT_EQUAL_UINT16(6500, decoded.longHoldMs);
  TEST_ASSERT_EQUAL_UINT16(600, decoded.pwmMinUs);

  blob[10] ^= 0x01;
  TEST_ASSERT_FALSE(rpb::decodeSettings(blob, written, decoded));
  TEST_ASSERT_FALSE(rpb::decodeSettings(blob, written - 1, decoded));
}

void test_action_parse_and_errors() {
  const std::string valid = actionJson(kIdA, "tap", 1800000000);
  rpb::ActionCommand parsed;
  rpb::ProtocolError error = rpb::ProtocolError::None;
  TEST_ASSERT_TRUE(rpb::parseActionCommand(valid.data(), valid.size(), parsed,
                                           error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::None, error);
  TEST_ASSERT_TRUE(parsed.hasId);
  TEST_ASSERT_EQUAL_STRING(kIdA, parsed.id);
  TEST_ASSERT_EQUAL_INT64(1800000000, parsed.exp);
  TEST_ASSERT_EQUAL(rpb::Action::Tap, parsed.action);

  const std::string force = actionJson(kIdA, "force_off", 1800000001);
  TEST_ASSERT_TRUE(rpb::parseActionCommand(force.data(), force.size(), parsed,
                                           error));
  TEST_ASSERT_EQUAL(rpb::Action::ForceOff, parsed.action);

  const std::string badAction = actionJson(kIdA, "double_tap", 1800000000);
  TEST_ASSERT_FALSE(rpb::parseActionCommand(badAction.data(), badAction.size(),
                                            parsed, error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::InvalidAction, error);
  TEST_ASSERT_TRUE(parsed.hasId);

  const std::string badId = actionJson("short", "tap", 1800000000);
  TEST_ASSERT_FALSE(rpb::parseActionCommand(badId.data(), badId.size(), parsed,
                                            error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::InvalidId, error);

  const std::string badVersion =
      "{\"v\":2,\"id\":\"12345678-1234-4123-8123-123456789abc\","
      "\"action\":\"tap\",\"exp\":1800000000}";
  TEST_ASSERT_FALSE(rpb::parseActionCommand(badVersion.data(),
                                            badVersion.size(), parsed, error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::UnsupportedVersion, error);
  TEST_ASSERT_TRUE(parsed.hasId);

  std::string huge(rpb::kMaxPayloadBytes + 1, 'x');
  TEST_ASSERT_FALSE(rpb::parseActionCommand(huge.data(), huge.size(), parsed,
                                            error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::TooLarge, error);

  const char* malformed = "{\"v\":1,\"id\":";
  TEST_ASSERT_FALSE(rpb::parseActionCommand(malformed, std::strlen(malformed),
                                            parsed, error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::Malformed, error);
}

void test_config_parse_and_validation() {
  std::string json = configJson(kIdA, 1800000000, 3, 35.0, 55.5, 250);
  rpb::ConfigCommand parsed;
  rpb::ProtocolError error = rpb::ProtocolError::None;
  TEST_ASSERT_TRUE(rpb::parseConfigCommand(json.data(), json.size(), parsed,
                                           error));
  TEST_ASSERT_EQUAL_UINT32(3, parsed.baseRevision);
  TEST_ASSERT_EQUAL_INT(350, parsed.update.restDeciDegrees);
  TEST_ASSERT_EQUAL_INT(555, parsed.update.pressDeciDegrees);
  TEST_ASSERT_EQUAL_UINT16(250, parsed.update.tapHoldMs);
  TEST_ASSERT_FALSE(parsed.update.hasLongHold);
  TEST_ASSERT_TRUE(rpb::validateUpdate(parsed.update, false));

  const std::string integerAngles =
      "{\"v\":1,\"id\":\"12345678-1234-4123-8123-123456789abc\","
      "\"exp\":1800000000,\"base_rev\":3,\"rest_deg\":35,"
      "\"press_deg\":55,\"tap_hold_ms\":200}";
  TEST_ASSERT_TRUE(rpb::parseConfigCommand(integerAngles.data(),
                                           integerAngles.size(), parsed, error));
  TEST_ASSERT_EQUAL_INT(350, parsed.update.restDeciDegrees);
  TEST_ASSERT_EQUAL_INT(550, parsed.update.pressDeciDegrees);
  TEST_ASSERT_TRUE(rpb::validateUpdate(parsed.update, false));

  const std::string fractionalHold =
      "{\"v\":1,\"id\":\"12345678-1234-4123-8123-123456789abc\","
      "\"exp\":1800000000,\"base_rev\":3,\"rest_deg\":35,"
      "\"press_deg\":55,\"tap_hold_ms\":200.5}";
  TEST_ASSERT_FALSE(rpb::parseConfigCommand(fractionalHold.data(),
                                            fractionalHold.size(), parsed,
                                            error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::InvalidField, error);

  std::string withLong = configJson(kIdB, 1800000000, 3, 35.0, 55.5, 250);
  withLong.pop_back();
  withLong += ",\"long_hold_ms\":6500}";
  TEST_ASSERT_TRUE(rpb::parseConfigCommand(withLong.data(), withLong.size(),
                                           parsed, error));
  TEST_ASSERT_TRUE(parsed.update.hasLongHold);
  TEST_ASSERT_EQUAL_UINT16(6500, parsed.update.longHoldMs);
  TEST_ASSERT_FALSE(rpb::validateUpdate(parsed.update, false));
  TEST_ASSERT_TRUE(rpb::validateUpdate(parsed.update, true));

  std::string badStep = configJson(kIdA, 1800000000, 3, 35.2, 55.5, 250);
  TEST_ASSERT_FALSE(rpb::parseConfigCommand(badStep.data(), badStep.size(),
                                            parsed, error));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::InvalidField, error);

  std::string badHold = configJson(kIdA, 1800000000, 3, 35.0, 55.5, 5);
  TEST_ASSERT_TRUE(rpb::parseConfigCommand(badHold.data(), badHold.size(),
                                           parsed, error));
  TEST_ASSERT_FALSE(rpb::validateUpdate(parsed.update, false));

  std::string closeAngles = configJson(kIdA, 1800000000, 3, 35.0, 35.5, 200);
  TEST_ASSERT_TRUE(rpb::parseConfigCommand(closeAngles.data(),
                                           closeAngles.size(), parsed, error));
  TEST_ASSERT_FALSE(rpb::validateUpdate(parsed.update, false));
}

void test_command_time_window() {
  TEST_ASSERT_EQUAL(rpb::ProtocolError::None,
                    rpb::checkCommandTime(1030, 1000));
  TEST_ASSERT_NOT_EQUAL(rpb::ProtocolError::None,
                        rpb::checkCommandTime(1000, 1000));
  TEST_ASSERT_NOT_EQUAL(rpb::ProtocolError::None,
                        rpb::checkCommandTime(1121, 1000));
  TEST_ASSERT_EQUAL(rpb::ProtocolError::None,
                    rpb::checkCommandTime(1120, 1000));
  TEST_ASSERT_NOT_EQUAL(rpb::ProtocolError::None,
                        rpb::checkCommandTime(1010, 0));
}

void test_journal_capacity_prune_and_lookup() {
  rpb::Journal journal;
  TEST_ASSERT_TRUE(journal.empty());
  for (int i = 0; i < static_cast<int>(rpb::kMaxJournalEntries); ++i) {
    rpb::JournalEntry entry;
    const std::string id = makeId(i);
    std::strcpy(entry.id, id.c_str());
    entry.status = rpb::CommandStatus::Done;
    entry.expiresAt = 2000u + static_cast<std::uint32_t>(i);
    entry.updatedAt = i == 0 ? 1900u : 2000u;
    TEST_ASSERT_TRUE(journal.add(entry));
  }
  TEST_ASSERT_EQUAL_UINT32(rpb::kMaxJournalEntries, journal.size());
  rpb::JournalEntry overflow;
  std::strcpy(overflow.id, makeId(999).c_str());
  overflow.expiresAt = 3000;
  overflow.updatedAt = 2000;
  TEST_ASSERT_FALSE(journal.add(overflow));
  TEST_ASSERT_EQUAL_UINT32(rpb::kMaxJournalEntries, journal.size());

  journal.prune(2000);
  // Even the first expired command stays as a tombstone for the retention
  // window after its last update, so an unexpired record is never evicted.
  TEST_ASSERT_EQUAL_UINT32(rpb::kMaxJournalEntries, journal.size());
  TEST_ASSERT_TRUE(journal.find(makeId(0).c_str()) != nullptr);
  TEST_ASSERT_FALSE(journal.add(overflow));

  // Once both exp and the independent tombstone window have elapsed, the
  // oldest record is freed without touching newer records.
  journal.prune(2200);
  TEST_ASSERT_EQUAL_UINT32(rpb::kMaxJournalEntries - 1, journal.size());
  TEST_ASSERT_TRUE(journal.find(makeId(0).c_str()) == nullptr);
  TEST_ASSERT_TRUE(journal.find(makeId(1).c_str()) != nullptr);
  TEST_ASSERT_TRUE(journal.add(overflow));

  rpb::Journal retained;
  rpb::JournalEntry shortLived;
  std::strcpy(shortLived.id, kIdB);
  shortLived.expiresAt = 1100;
  shortLived.updatedAt = 1000;
  TEST_ASSERT_TRUE(retained.add(shortLived));
  retained.prune(1200);
  TEST_ASSERT_EQUAL_UINT32(1, retained.size());
  retained.prune(1299);
  TEST_ASSERT_EQUAL_UINT32(1, retained.size());
  retained.prune(1300);
  TEST_ASSERT_EQUAL_UINT32(0, retained.size());
}

void test_journal_roundtrip_and_recovery() {
  rpb::Journal journal;
  rpb::JournalEntry first;
  std::strcpy(first.id, kIdA);
  first.kind = rpb::CommandKind::Action;
  first.status = rpb::CommandStatus::Started;
  first.reason = rpb::Reason::None;
  first.expiresAt = 1800000030;
  first.updatedAt = 1800000001;
  TEST_ASSERT_TRUE(journal.add(first));
  rpb::JournalEntry second;
  std::strcpy(second.id, kIdB);
  second.kind = rpb::CommandKind::Config;
  second.status = rpb::CommandStatus::Rejected;
  second.reason = rpb::Reason::Busy;
  second.expiresAt = 1800000040;
  second.updatedAt = 1800000002;
  TEST_ASSERT_TRUE(journal.add(second));

  const std::size_t size = journal.encodedSize();
  std::uint8_t blob[2048] = {};
  std::size_t written = 0;
  TEST_ASSERT_TRUE(journal.encode(blob, sizeof(blob), written));
  TEST_ASSERT_EQUAL_UINT32(size, written);

  rpb::Journal decoded;
  TEST_ASSERT_TRUE(rpb::Journal::decode(blob, written, decoded));
  TEST_ASSERT_EQUAL_UINT32(2, decoded.size());
  TEST_ASSERT_TRUE(decoded.find(kIdA) != nullptr);
  TEST_ASSERT_EQUAL(rpb::CommandStatus::Started, decoded.find(kIdA)->status);
  TEST_ASSERT_EQUAL(rpb::Reason::Busy, decoded.find(kIdB)->reason);

  TEST_ASSERT_TRUE(decoded.markInterruptedAsUnknown(1800000005));
  TEST_ASSERT_EQUAL(rpb::CommandStatus::Unknown, decoded.find(kIdA)->status);
  TEST_ASSERT_FALSE(decoded.markInterruptedAsUnknown(1800000006));

  blob[written / 2] ^= 0x80;
  rpb::Journal corrupt;
  TEST_ASSERT_FALSE(rpb::Journal::decode(blob, written, corrupt));
  TEST_ASSERT_FALSE(rpb::Journal::decode(blob, written - 1, corrupt));
}

void test_reason_and_error_names_are_stable() {
  TEST_ASSERT_EQUAL_STRING("busy", rpb::reasonName(rpb::Reason::Busy));
  TEST_ASSERT_EQUAL_STRING("stale_revision",
                           rpb::reasonName(rpb::Reason::StaleRevision));
  TEST_ASSERT_EQUAL_STRING("tap", rpb::actionName(rpb::Action::Tap));
  TEST_ASSERT_EQUAL_STRING("too_large",
                           rpb::protocolErrorName(rpb::ProtocolError::TooLarge));
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_settings_validation);
  RUN_TEST(test_settings_update_and_codec);
  RUN_TEST(test_action_parse_and_errors);
  RUN_TEST(test_config_parse_and_validation);
  RUN_TEST(test_command_time_window);
  RUN_TEST(test_journal_capacity_prune_and_lookup);
  RUN_TEST(test_journal_roundtrip_and_recovery);
  RUN_TEST(test_reason_and_error_names_are_stable);
  return UNITY_END();
}
