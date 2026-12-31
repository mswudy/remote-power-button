#include "rpb/protocol.h"

#include <ArduinoJson.h>

#include <cmath>
#include <cstring>

#include "rpb/constants.h"
#include "rpb/journal.h"

namespace rpb {
namespace {

void setError(ProtocolError& out, ProtocolError error) { out = error; }

bool copyJsonString(JsonVariantConst value, char* destination,
                    std::size_t capacity) {
  if (!value.is<const char*>()) return false;
  const char* text = value.as<const char*>();
  if (text == nullptr) return false;
  const std::size_t length = std::strlen(text);
  if (length + 1 > capacity) return false;
  std::memcpy(destination, text, length + 1);
  return true;
}

bool readInt64(JsonVariantConst value, std::int64_t& out) {
  if (!value.is<long long>()) return false;
  out = static_cast<std::int64_t>(value.as<long long>());
  return true;
}

bool readU32(JsonVariantConst value, std::uint32_t& out) {
  if (!value.is<long long>()) return false;
  const long long number = value.as<long long>();
  if (number < 0 || number > 0xFFFFFFFFLL) return false;
  out = static_cast<std::uint32_t>(number);
  return true;
}

bool readU16Range(JsonVariantConst value, std::uint16_t minValue,
                  std::uint16_t maxValue, std::uint16_t& out) {
  if (!value.is<long long>()) return false;
  const long long number = value.as<long long>();
  if (number < minValue || number > maxValue) return false;
  out = static_cast<std::uint16_t>(number);
  return true;
}

// Reads degrees as JSON numbers with at most one decimal digit and converts
// to tenths of a degree. Range/step validation is done by validateUpdate().
bool readDegrees(JsonVariantConst value, int& outDeciDegrees) {
  if (!value.is<double>()) return false;
  const double degrees = value.as<double>();
  if (!std::isfinite(degrees)) return false;
  const double scaled = degrees * 10.0;
  const double rounded = std::nearbyint(scaled);
  if (std::fabs(scaled - rounded) > 1e-6) return false;
  if (rounded < -100.0 || rounded > 10000.0) return false;
  outDeciDegrees = static_cast<int>(rounded);
  return true;
}

bool parseCommonId(JsonObjectConst object, bool& hasId, char* id,
                   bool& hasExp, std::int64_t& exp) {
  const JsonVariantConst idValue = object["id"];
  if (!copyJsonString(idValue, id, kMaxCommandIdLength + 1) ||
      !isValidCommandId(id)) {
    return false;
  }
  hasId = true;
  const JsonVariantConst expValue = object["exp"];
  if (!readInt64(expValue, exp)) return false;
  hasExp = true;
  return true;
}

bool parseEnvelope(const char* data, std::size_t length, JsonDocument& document,
                   ProtocolError& error) {
  if (length == 0) {
    setError(error, ProtocolError::Malformed);
    return false;
  }
  if (length > kMaxPayloadBytes) {
    setError(error, ProtocolError::TooLarge);
    return false;
  }
  const DeserializationError parseError =
      deserializeJson(document, data, length);
  if (parseError || !document.is<JsonObject>()) {
    setError(error, ProtocolError::Malformed);
    return false;
  }
  return true;
}

}  // namespace

bool parseActionCommand(const char* data, std::size_t length,
                        ActionCommand& output, ProtocolError& error) {
  output = ActionCommand{};
  error = ProtocolError::None;
  JsonDocument document;
  if (!parseEnvelope(data, length, document, error)) return false;
  const JsonObjectConst object = document.as<JsonObjectConst>();

  // Capture the correlation fields as early as possible, so an otherwise
  // invalid message that reuses a known ID can still be answered safely.
  if (!parseCommonId(object, output.hasId, output.id, output.hasExp,
                     output.exp)) {
    setError(error, ProtocolError::InvalidId);
    return false;
  }

  const JsonVariantConst version = object["v"];
  if (!version.is<long long>()) {
    setError(error, ProtocolError::MissingField);
    return false;
  }
  if (version.as<long long>() != kProtocolVersion) {
    setError(error, ProtocolError::UnsupportedVersion);
    return false;
  }

  const JsonVariantConst action = object["action"];
  if (!action.is<const char*>()) {
    setError(error, ProtocolError::InvalidAction);
    return false;
  }
  const char* actionText = action.as<const char*>();
  if (std::strcmp(actionText, "tap") == 0) {
    output.action = Action::Tap;
  } else if (std::strcmp(actionText, "force_off") == 0) {
    output.action = Action::ForceOff;
  } else {
    setError(error, ProtocolError::InvalidAction);
    return false;
  }
  return true;
}

bool parseConfigCommand(const char* data, std::size_t length,
                        ConfigCommand& output, ProtocolError& error) {
  output = ConfigCommand{};
  error = ProtocolError::None;
  JsonDocument document;
  if (!parseEnvelope(data, length, document, error)) return false;
  const JsonObjectConst object = document.as<JsonObjectConst>();

  if (!parseCommonId(object, output.hasId, output.id, output.hasExp,
                     output.exp)) {
    setError(error, ProtocolError::InvalidId);
    return false;
  }

  const JsonVariantConst version = object["v"];
  if (!version.is<long long>()) {
    setError(error, ProtocolError::MissingField);
    return false;
  }
  if (version.as<long long>() != kProtocolVersion) {
    setError(error, ProtocolError::UnsupportedVersion);
    return false;
  }

  if (!readU32(object["base_rev"], output.baseRevision)) {
    setError(error, ProtocolError::InvalidField);
    return false;
  }
  output.hasBaseRevision = true;
  if (!readDegrees(object["rest_deg"], output.update.restDeciDegrees) ||
      !readDegrees(object["press_deg"], output.update.pressDeciDegrees)) {
    setError(error, ProtocolError::InvalidField);
    return false;
  }
  if (!readU16Range(object["tap_hold_ms"], 0, 65535,
                    output.update.tapHoldMs)) {
    setError(error, ProtocolError::InvalidField);
    return false;
  }

  const JsonVariantConst longHold = object["long_hold_ms"];
  if (!longHold.isNull()) {
    if (!readU16Range(longHold, 0, 65535, output.update.longHoldMs)) {
      setError(error, ProtocolError::InvalidField);
      return false;
    }
    output.update.hasLongHold = true;
  }
  return true;
}

ProtocolError checkCommandTime(std::int64_t exp, std::int64_t nowUnixSeconds) {
  if (nowUnixSeconds <= 0) return ProtocolError::InvalidField;
  if (exp <= nowUnixSeconds) return ProtocolError::InvalidField;
  if (exp > nowUnixSeconds + kMaxFutureSeconds) return ProtocolError::InvalidField;
  return ProtocolError::None;
}

const char* protocolErrorName(ProtocolError error) {
  switch (error) {
    case ProtocolError::None:
      return "none";
    case ProtocolError::TooLarge:
      return "too_large";
    case ProtocolError::Malformed:
      return "malformed";
    case ProtocolError::UnsupportedVersion:
      return "unsupported_version";
    case ProtocolError::InvalidId:
      return "invalid_id";
    case ProtocolError::InvalidAction:
      return "invalid_action";
    case ProtocolError::InvalidField:
      return "invalid_field";
    case ProtocolError::MissingField:
      return "missing_field";
  }
  return "unknown";
}

const char* actionName(Action action) {
  switch (action) {
    case Action::Tap:
      return "tap";
    case Action::ForceOff:
      return "force_off";
  }
  return "tap";
}

}  // namespace rpb

