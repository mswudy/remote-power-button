#pragma once

#include <cstddef>
#include <cstdint>

#include "rpb/journal.h"
#include "rpb/settings.h"

namespace rpb {

constexpr std::size_t kSettingsBlobSize = 26;
constexpr std::size_t kJournalHeaderSize = 8;
constexpr std::size_t kJournalCrcSize = 4;

bool encodeSettings(const Settings& settings, std::uint8_t* out,
                    std::size_t capacity, std::size_t& written);
bool decodeSettings(const std::uint8_t* data, std::size_t length,
                    Settings& output);

std::uint32_t crc32(const std::uint8_t* data, std::size_t length);

}  // namespace rpb
