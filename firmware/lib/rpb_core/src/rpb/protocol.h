#pragma once

#include <cstddef>
#include <cstdint>

#include "rpb/settings.h"

namespace rpb {

enum class Action : std::uint8_t {
  Tap,
  ForceOff,
};

enum class ProtocolError : std::uint8_t {
  None,
  TooLarge,
  Malformed,
  UnsupportedVersion,
  InvalidId,
  InvalidAction,
  InvalidField,
  MissingField,
};

struct ActionCommand {
  bool hasId = false;
  char id[kMaxCommandIdLength + 1] = {};
  bool hasExp = false;
  std::int64_t exp = 0;
  Action action = Action::Tap;
};

struct ConfigCommand {
  bool hasId = false;
  char id[kMaxCommandIdLength + 1] = {};
  bool hasExp = false;
  std::int64_t exp = 0;
  bool hasBaseRevision = false;
  std::uint32_t baseRevision = 0;
  SettingsUpdate update;
};

bool parseActionCommand(const char* data, std::size_t length,
                        ActionCommand& output, ProtocolError& error);
bool parseConfigCommand(const char* data, std::size_t length,
                        ConfigCommand& output, ProtocolError& error);
ProtocolError checkCommandTime(std::int64_t exp, std::int64_t nowUnixSeconds);
const char* protocolErrorName(ProtocolError error);
const char* actionName(Action action);

}  // namespace rpb

