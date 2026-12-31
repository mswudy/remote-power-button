#include "rpb/journal.h"

#include <cctype>
#include <cstring>

#include "rpb/codec.h"

namespace rpb {

bool isValidCommandId(const char* id) {
  if (id == nullptr) return false;
  const std::size_t length = std::strlen(id);
  if (length < kMinCommandIdLength || length > kMaxCommandIdLength) {
    return false;
  }
  for (std::size_t i = 0; i < length; ++i) {
    const unsigned char c = static_cast<unsigned char>(id[i]);
    if (!std::isalnum(c) && c != '-' && c != '_') return false;
  }
  return true;
}

const char* reasonName(Reason reason) {
  switch (reason) {
    case Reason::None:
      return "none";
    case Reason::Busy:
      return "busy";
    case Reason::Cooldown:
      return "cooldown";
    case Reason::Uncalibrated:
      return "uncalibrated";
    case Reason::NotReady:
      return "not_ready";
    case Reason::Expired:
      return "expired";
    case Reason::TimeInvalid:
      return "time_invalid";
    case Reason::StaleRevision:
      return "stale_revision";
    case Reason::UnsupportedAction:
      return "unsupported_action";
    case Reason::InvalidSettings:
      return "invalid_settings";
    case Reason::StorageError:
      return "storage_error";
    case Reason::LocalEditPending:
      return "local_edit_pending";
    case Reason::Capacity:
      return "capacity";
    case Reason::InvalidRequest:
      return "invalid_request";
    case Reason::Retained:
      return "retained";
    case Reason::Malformed:
      return "malformed";
    case Reason::UnsupportedField:
      return "unsupported_field";
  }
  return "unknown";
}

bool isKnownReason(Reason reason) {
  return static_cast<std::uint8_t>(reason) <=
         static_cast<std::uint8_t>(Reason::UnsupportedField);
}

void Journal::clear() {
  entries_.fill(JournalEntry{});
  count_ = 0;
}

const JournalEntry* Journal::find(const char* id) const {
  if (id == nullptr) return nullptr;
  for (std::size_t i = 0; i < count_; ++i) {
    if (std::strcmp(entries_[i].id, id) == 0) return &entries_[i];
  }
  return nullptr;
}

JournalEntry* Journal::find(const char* id) {
  if (id == nullptr) return nullptr;
  for (std::size_t i = 0; i < count_; ++i) {
    if (std::strcmp(entries_[i].id, id) == 0) return &entries_[i];
  }
  return nullptr;
}

bool Journal::add(const JournalEntry& entry) {
  if (!isValidCommandId(entry.id) || find(entry.id) != nullptr ||
      count_ >= kMaxJournalEntries) {
    return false;
  }
  entries_[count_] = entry;
  ++count_;
  return true;
}

void Journal::prune(std::uint32_t nowEpochSeconds) {
  std::size_t writeIndex = 0;
  for (std::size_t readIndex = 0; readIndex < count_; ++readIndex) {
    const JournalEntry& entry = entries_[readIndex];
    const bool commandStillValid = entry.expiresAt > nowEpochSeconds;
    const bool tombstoneStillRetained =
        static_cast<std::uint64_t>(entry.updatedAt) +
                kCommandTombstoneRetentionSeconds >
            nowEpochSeconds;
    if (commandStillValid || tombstoneStillRetained) {
      if (writeIndex != readIndex) entries_[writeIndex] = entries_[readIndex];
      ++writeIndex;
    }
  }
  for (std::size_t i = writeIndex; i < count_; ++i) entries_[i] = JournalEntry{};
  count_ = writeIndex;
}

bool Journal::markInterruptedAsUnknown(std::uint32_t nowEpochSeconds) {
  bool changed = false;
  for (std::size_t i = 0; i < count_; ++i) {
    if (entries_[i].status == CommandStatus::Started) {
      entries_[i].status = CommandStatus::Unknown;
      entries_[i].reason = Reason::None;
      // Keep the original update time so tombstone retention is not extended
      // by an arbitrary boot-time clock value.
      if (nowEpochSeconds > entries_[i].updatedAt) {
        entries_[i].updatedAt = nowEpochSeconds;
      }
      changed = true;
    }
  }
  return changed;
}

}  // namespace rpb
