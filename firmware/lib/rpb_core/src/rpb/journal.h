#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

#include "rpb/constants.h"

namespace rpb {

enum class CommandKind : std::uint8_t {
  Action = 1,
  Config = 2,
};

enum class CommandStatus : std::uint8_t {
  Started = 0,
  Done = 1,
  Rejected = 2,
  Unknown = 3,
};

enum class Reason : std::uint8_t {
  None = 0,
  Busy,
  Cooldown,
  Uncalibrated,
  NotReady,
  Expired,
  TimeInvalid,
  StaleRevision,
  UnsupportedAction,
  InvalidSettings,
  StorageError,
  LocalEditPending,
  Capacity,
  InvalidRequest,
  Retained,
  Malformed,
  UnsupportedField,
};

struct JournalEntry {
  char id[kMaxCommandIdLength + 1] = {};
  CommandKind kind = CommandKind::Action;
  CommandStatus status = CommandStatus::Started;
  Reason reason = Reason::None;
  std::uint32_t expiresAt = 0;
  std::uint32_t updatedAt = 0;
};

bool isValidCommandId(const char* id);
const char* reasonName(Reason reason);
bool isKnownReason(Reason reason);

class Journal {
 public:
  void clear();
  std::size_t size() const { return count_; }
  bool empty() const { return count_ == 0; }

  const JournalEntry* find(const char* id) const;
  JournalEntry* find(const char* id);

  // Callers prune expired records first. add() never evicts an unexpired
  // record; when full it returns false and leaves the journal unchanged.
  bool add(const JournalEntry& entry);
  void prune(std::uint32_t nowEpochSeconds);
  bool markInterruptedAsUnknown(std::uint32_t nowEpochSeconds);

  const JournalEntry& at(std::size_t index) const { return entries_[index]; }

  std::size_t encodedSize() const;
  bool encode(std::uint8_t* out, std::size_t capacity,
              std::size_t& written) const;
  static bool decode(const std::uint8_t* data, std::size_t length,
                     Journal& output);

 private:
  std::array<JournalEntry, kMaxJournalEntries> entries_ = {};
  std::size_t count_ = 0;
};

}  // namespace rpb

