#include "rpb/codec.h"

#include <cstring>

namespace rpb {
namespace {

constexpr std::uint8_t kSettingsMagic[4] = {'R', 'P', 'B', 'S'};
constexpr std::uint8_t kJournalMagic[4] = {'R', 'P', 'B', 'J'};
constexpr std::uint8_t kBlobVersion = 1;

void putU16(std::uint8_t*& p, std::uint16_t value) {
  *p++ = static_cast<std::uint8_t>(value & 0xff);
  *p++ = static_cast<std::uint8_t>((value >> 8) & 0xff);
}

void putU32(std::uint8_t*& p, std::uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) {
    *p++ = static_cast<std::uint8_t>((value >> shift) & 0xff);
  }
}

std::uint16_t getU16(const std::uint8_t*& p) {
  const std::uint16_t value =
      static_cast<std::uint16_t>(p[0]) |
      static_cast<std::uint16_t>(static_cast<std::uint16_t>(p[1]) << 8);
  p += 2;
  return value;
}

std::uint32_t getU32(const std::uint8_t*& p) {
  std::uint32_t value = 0;
  for (int shift = 0; shift < 32; shift += 8) {
    value |= static_cast<std::uint32_t>(*p++) << shift;
  }
  return value;
}

bool statusIsKnown(std::uint8_t value) {
  return value <= static_cast<std::uint8_t>(CommandStatus::Unknown);
}

bool kindIsKnown(std::uint8_t value) {
  return value == static_cast<std::uint8_t>(CommandKind::Action) ||
         value == static_cast<std::uint8_t>(CommandKind::Config);
}

constexpr std::size_t kJournalFieldsAfterId = 1 + 1 + 1 + 1 + 4 + 4;

}  // namespace

std::uint32_t crc32(const std::uint8_t* data, std::size_t length) {
  std::uint32_t crc = 0xFFFFFFFFu;
  for (std::size_t i = 0; i < length; ++i) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; ++bit) {
      const std::uint32_t mask = static_cast<std::uint32_t>(-(crc & 1u));
      crc = (crc >> 1) ^ (0xEDB88320u & mask);
    }
  }
  return ~crc;
}

bool encodeSettings(const Settings& s, std::uint8_t* out, std::size_t capacity,
                    std::size_t& written) {
  if (out == nullptr || capacity < kSettingsBlobSize ||
      !validateSettings(s)) {
    return false;
  }
  std::uint8_t* p = out;
  std::memcpy(p, kSettingsMagic, sizeof(kSettingsMagic));
  p += sizeof(kSettingsMagic);
  *p++ = kBlobVersion;
  *p++ = s.calibrated ? 1 : 0;
  putU32(p, s.revision);
  putU16(p, static_cast<std::uint16_t>(s.restDeciDegrees));
  putU16(p, static_cast<std::uint16_t>(s.pressDeciDegrees));
  putU16(p, s.tapHoldMs);
  putU16(p, s.longHoldMs);
  putU16(p, s.pwmMinUs);
  putU16(p, s.pwmMaxUs);
  const std::uint32_t checksum = crc32(out, static_cast<std::size_t>(p - out));
  putU32(p, checksum);
  written = static_cast<std::size_t>(p - out);
  return written == kSettingsBlobSize;
}

bool decodeSettings(const std::uint8_t* data, std::size_t length,
                    Settings& output) {
  if (data == nullptr || length != kSettingsBlobSize ||
      std::memcmp(data, kSettingsMagic, sizeof(kSettingsMagic)) != 0) {
    return false;
  }
  const std::uint32_t expected =
      crc32(data, kSettingsBlobSize - sizeof(std::uint32_t));
  const std::uint8_t* tail = data + kSettingsBlobSize - sizeof(std::uint32_t);
  if (getU32(tail) != expected) return false;

  const std::uint8_t* p = data + sizeof(kSettingsMagic);
  if (*p++ != kBlobVersion) return false;
  const std::uint8_t flags = *p++;
  if ((flags & 0xFEu) != 0) return false;
  Settings s;
  s.calibrated = (flags & 0x01u) != 0;
  s.revision = getU32(p);
  s.restDeciDegrees = static_cast<std::int16_t>(getU16(p));
  s.pressDeciDegrees = static_cast<std::int16_t>(getU16(p));
  s.tapHoldMs = getU16(p);
  s.longHoldMs = getU16(p);
  s.pwmMinUs = getU16(p);
  s.pwmMaxUs = getU16(p);
  if (!validateSettings(s)) return false;
  output = s;
  return true;
}

std::size_t Journal::encodedSize() const {
  std::size_t total = kJournalHeaderSize;
  for (std::size_t i = 0; i < count_; ++i) {
    total += 1 + std::strlen(entries_[i].id) + kJournalFieldsAfterId;
  }
  return total + kJournalCrcSize;
}

bool Journal::encode(std::uint8_t* out, std::size_t capacity,
                     std::size_t& written) const {
  const std::size_t needed = encodedSize();
  if (out == nullptr || capacity < needed || needed > 4096) return false;
  std::uint8_t* start = out;
  std::uint8_t* p = out;
  std::memcpy(p, kJournalMagic, sizeof(kJournalMagic));
  p += sizeof(kJournalMagic);
  *p++ = kBlobVersion;
  *p++ = static_cast<std::uint8_t>(count_);
  putU16(p, 0);
  for (std::size_t i = 0; i < count_; ++i) {
    const JournalEntry& e = entries_[i];
    const std::size_t idLength = std::strlen(e.id);
    *p++ = static_cast<std::uint8_t>(idLength);
    std::memcpy(p, e.id, idLength);
    p += idLength;
    *p++ = static_cast<std::uint8_t>(e.kind);
    *p++ = static_cast<std::uint8_t>(e.status);
    *p++ = static_cast<std::uint8_t>(e.reason);
    *p++ = 0;
    putU32(p, e.expiresAt);
    putU32(p, e.updatedAt);
  }
  const std::uint32_t checksum = crc32(start, static_cast<std::size_t>(p - start));
  putU32(p, checksum);
  written = static_cast<std::size_t>(p - start);
  return written == needed;
}

bool Journal::decode(const std::uint8_t* data, std::size_t length,
                     Journal& output) {
  if (data == nullptr || length < kJournalHeaderSize + kJournalCrcSize ||
      std::memcmp(data, kJournalMagic, sizeof(kJournalMagic)) != 0) {
    return false;
  }
  const std::uint32_t expected =
      crc32(data, length - kJournalCrcSize);
  const std::uint8_t* tail = data + length - kJournalCrcSize;
  const std::uint8_t* crcPointer = tail;
  if (getU32(crcPointer) != expected) return false;

  Journal parsed;
  const std::uint8_t* p = data + sizeof(kJournalMagic);
  if (*p++ != kBlobVersion) return false;
  const std::uint8_t count = *p++;
  if (count > kMaxJournalEntries) return false;
  if (getU16(p) != 0) return false;

  for (std::size_t i = 0; i < count; ++i) {
    if (static_cast<std::size_t>(tail - p) < 1 + kJournalFieldsAfterId) {
      return false;
    }
    const std::uint8_t idLength = *p++;
    if (idLength < kMinCommandIdLength || idLength > kMaxCommandIdLength) {
      return false;
    }
    if (static_cast<std::size_t>(tail - p) <
        static_cast<std::size_t>(idLength) + kJournalFieldsAfterId) {
      return false;
    }
    JournalEntry e;
    std::memcpy(e.id, p, idLength);
    e.id[idLength] = '\0';
    p += idLength;
    if (!isValidCommandId(e.id)) return false;
    const std::uint8_t kind = *p++;
    const std::uint8_t status = *p++;
    const std::uint8_t reason = *p++;
    if (!kindIsKnown(kind) || !statusIsKnown(status) ||
        !isKnownReason(static_cast<Reason>(reason))) {
      return false;
    }
    if (*p++ != 0) return false;
    e.kind = static_cast<CommandKind>(kind);
    e.status = static_cast<CommandStatus>(status);
    e.reason = static_cast<Reason>(reason);
    e.expiresAt = getU32(p);
    e.updatedAt = getU32(p);
    if (parsed.find(e.id) != nullptr) return false;
    if (!parsed.add(e)) return false;
  }
  if (p != tail) return false;
  output = parsed;
  return true;
}

}  // namespace rpb
