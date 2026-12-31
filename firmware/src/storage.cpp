#include "storage.h"

#include <algorithm>

#include "rpb/codec.h"

namespace rpb_app {
namespace {

constexpr const char* kNamespace = "rpb";
constexpr const char* kSettingsKey = "settings";
constexpr const char* kJournalKey = "journal";
constexpr std::size_t kJournalBufferSize =
    rpb::kJournalHeaderSize +
    rpb::kMaxJournalEntries *
        (1 + rpb::kMaxCommandIdLength + 1 + 1 + 1 + 1 + 4 + 4) +
    rpb::kJournalCrcSize;

}  // namespace

bool Storage::begin() {
  ready_ = preferences_.begin(kNamespace, false);
  return ready_;
}

LoadStatus Storage::loadSettings(rpb::Settings& settings) {
  if (!ready_) return LoadStatus::Invalid;
  const std::size_t length = preferences_.getBytesLength(kSettingsKey);
  if (length == 0) return LoadStatus::Missing;
  if (length != rpb::kSettingsBlobSize) return LoadStatus::Invalid;
  std::uint8_t buffer[rpb::kSettingsBlobSize] = {};
  if (preferences_.getBytes(kSettingsKey, buffer, sizeof(buffer)) != length) {
    return LoadStatus::Invalid;
  }
  rpb::Settings decoded;
  if (!rpb::decodeSettings(buffer, length, decoded)) {
    return LoadStatus::Invalid;
  }
  settings = decoded;
  return LoadStatus::Ok;
}

bool Storage::saveSettings(const rpb::Settings& settings) {
  if (!ready_) return false;
  std::uint8_t blob[rpb::kSettingsBlobSize] = {};
  std::size_t written = 0;
  if (!rpb::encodeSettings(settings, blob, sizeof(blob), written)) return false;
  return preferences_.putBytes(kSettingsKey, blob, written) == written;
}

LoadStatus Storage::loadJournal(rpb::Journal& journal) {
  if (!ready_) return LoadStatus::Invalid;
  const std::size_t length = preferences_.getBytesLength(kJournalKey);
  if (length == 0) {
    journal.clear();
    return LoadStatus::Missing;
  }
  if (length > kJournalBufferSize) return LoadStatus::Invalid;
  std::uint8_t buffer[kJournalBufferSize] = {};
  if (preferences_.getBytes(kJournalKey, buffer, length) != length) {
    return LoadStatus::Invalid;
  }
  rpb::Journal decoded;
  if (!rpb::Journal::decode(buffer, length, decoded)) return LoadStatus::Invalid;
  journal = decoded;
  return LoadStatus::Ok;
}

bool Storage::saveJournal(const rpb::Journal& journal) {
  if (!ready_) return false;
  std::uint8_t buffer[kJournalBufferSize] = {};
  std::size_t written = 0;
  if (!journal.encode(buffer, sizeof(buffer), written)) return false;
  return preferences_.putBytes(kJournalKey, buffer, written) == written;
}

}  // namespace rpb_app
