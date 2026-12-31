#include "app.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include <esp_event.h>
#include <esp_task_wdt.h>

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>

namespace rpb_app {
namespace {

constexpr char kOfflineStateJson[] = "{\"v\":1,\"online\":false,\"ready\":false}";
constexpr std::uint32_t kTaskWatchdogTimeoutSeconds = 10;
constexpr const char* kTopicSuffixCommand = "/cmd";
constexpr const char* kTopicSuffixConfigSet = "/config/set";
constexpr const char* kTopicSuffixState = "/state";
constexpr const char* kTopicSuffixConfig = "/config";
constexpr const char* kTopicSuffixEvent = "/event";

bool reached(std::uint32_t nowMs, std::uint32_t deadlineMs) {
  return static_cast<std::int32_t>(nowMs - deadlineMs) >= 0;
}

bool startsWith(const char* text, const char* prefix) {
  return std::strncmp(text, prefix, std::strlen(prefix)) == 0;
}

bool isPlaceholder(const char* text) {
  return text == nullptr || std::strstr(text, "replace-with") != nullptr;
}

bool isValidDeviceId(const char* id) {
  if (id == nullptr) return false;
  const std::size_t length = std::strlen(id);
  if (length == 0 || length > 32) return false;
  for (std::size_t i = 0; i < length; ++i) {
    const unsigned char c = static_cast<unsigned char>(id[i]);
    if (!std::isalnum(c) && c != '-' && c != '_') return false;
  }
  return true;
}

const char* reasonForProtocolError(rpb::ProtocolError error) {
  switch (error) {
    case rpb::ProtocolError::None:
      return "none";
    case rpb::ProtocolError::TooLarge:
      return "too_large";
    default:
      return "invalid_request";
  }
}

rpb::Reason journalReasonForSettingsError(rpb::SettingsError error) {
  return error == rpb::SettingsError::LongHoldUnsupported
             ? rpb::Reason::UnsupportedField
             : rpb::Reason::InvalidSettings;
}

const char* motionPhaseName(int phase) {
  switch (phase) {
    case 0:
      return "idle";
    case 1:
      return "moving_to_press";
    case 2:
      return "holding_press";
    case 3:
      return "moving_to_rest";
    case 4:
      return "cooldown";
    default:
      return "unknown";
  }
}

}  // namespace

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

void App::begin() {
  Serial.begin(kSerialBaud);
  delay(200);
  Serial.println();
  printBanner();

  setupWatchdog();

  inboundQueue_ = xQueueCreate(16, sizeof(QueuedMessage));
  if (inboundQueue_ == nullptr) {
    Serial.println("[error] cannot allocate inbound command queue");
  }
  outboundQueue_ = xQueueCreate(16, sizeof(QueuedOutbound));
  if (outboundQueue_ == nullptr) {
    Serial.println("[error] cannot allocate outbound MQTT queue");
  }

  loadPersistedState();
  if (!servo_.setup(kServoGpio, kServoPwmFrequencyHz,
                    kServoPwmResolutionBits, kServoPwmChannel)) {
    Serial.println("[error] LEDC PWM setup failed");
  }
  initializeServo();
  initializeNetwork();

  Serial.print("> ");
}

void App::loop() {
  if (watchdogAttached_) esp_task_wdt_reset();

  if (timeIsValid()) {
    const std::int64_t wallEpoch =
        static_cast<std::int64_t>(std::time(nullptr));
    if (wallEpoch > highestEpochSeen_) highestEpochSeen_ = wallEpoch;
  }

  loopNetwork();
  loopMotion();
  loopInbound();
  loopSerial();
  loopStateAnnouncements();

  if (watchdogAttached_) esp_task_wdt_reset();
}

void App::setupWatchdog() {
  esp_err_t result =
      esp_task_wdt_init(kTaskWatchdogTimeoutSeconds, true);
  if (result != ESP_OK && result != ESP_ERR_INVALID_STATE) {
    Serial.printf("[wdt] init failed: %d\n", static_cast<int>(result));
    return;
  }
  result = esp_task_wdt_add(nullptr);
  if (result == ESP_OK) {
    watchdogAttached_ = true;
    Serial.printf("[wdt] loop task guarded, timeout=%us\n",
                  static_cast<unsigned>(kTaskWatchdogTimeoutSeconds));
  } else {
    Serial.printf("[wdt] could not subscribe loop task: %d\n",
                  static_cast<int>(result));
  }
}

void App::loadPersistedState() {
  activeSettings_ = rpb::defaultSettings();
  draftSettings_ = activeSettings_;
  draftDirty_ = false;
  journal_.clear();
  journalFault_ = false;

  if (!storage_.begin()) {
    Serial.println("[storage] NVS unavailable; commands disabled until repaired");
    journalFault_ = true;
    return;
  }

  rpb::Settings stored = rpb::defaultSettings();
  const LoadStatus settingsStatus = storage_.loadSettings(stored);
  if (settingsStatus == LoadStatus::Ok) {
    activeSettings_ = stored;
    Serial.printf("[storage] settings loaded: calibrated=%s rev=%lu\n",
                  activeSettings_.calibrated ? "yes" : "no",
                  static_cast<unsigned long>(activeSettings_.revision));
  } else if (settingsStatus == LoadStatus::Missing) {
    Serial.println("[storage] no saved settings; local calibration required");
  } else {
    Serial.println(
        "[storage] settings corrupt; reset to safe uncalibrated defaults");
  }
  draftSettings_ = activeSettings_;

  rpb::Journal storedJournal;
  const LoadStatus journalStatus = storage_.loadJournal(storedJournal);
  if (journalStatus == LoadStatus::Ok) {
    journal_ = storedJournal;
    Serial.printf("[storage] journal loaded: %u record(s)\n",
                  static_cast<unsigned>(journal_.size()));
  } else if (journalStatus == LoadStatus::Missing) {
    Serial.println("[storage] no command journal yet");
    return;
  } else {
    Serial.println(
        "[storage] command journal corrupt; remote commands disabled");
    journal_.clear();
    journalFault_ = true;
    return;
  }

  // A persisted "started" record means power was lost during work. It may
  // already have physically pressed the button, so it must never be re-run.
  if (journal_.markInterruptedAsUnknown(0)) {
    if (!persistJournal()) {
      Serial.println("[storage] could not persist recovered journal");
    }
  }
}

void App::initializeServo() {
  if (activeSettings_.calibrated) {
    const std::uint16_t restUs =
        rpb::angleToPulseUs(activeSettings_.restDeciDegrees, activeSettings_);
    servo_.enable(restUs);
    if (servo_.isEnabled()) {
      Serial.printf("[servo] enabled at rest %u us\n",
                    static_cast<unsigned>(restUs));
    } else {
      Serial.println("[servo] calibrated settings present but PWM is disabled");
    }
  } else {
    servo_.disable();
    Serial.println("[servo] output off until calibrated");
  }
}

// ---------------------------------------------------------------------------
// Network and MQTT transport
// ---------------------------------------------------------------------------

void App::initializeNetwork() {
  networkEnabled_ = false;
  mqttStarted_ = false;
#if RPB_HAS_SECRETS
  if (!isValidDeviceId(RPB_DEVICE_ID)) {
    Serial.println("[net] invalid RPB_DEVICE_ID; network disabled");
    return;
  }
  if (isPlaceholder(RPB_WIFI_SSID) || std::strlen(RPB_WIFI_SSID) == 0 ||
      isPlaceholder(RPB_DEVICE_ID) ||
      isPlaceholder(RPB_MQTT_URI) || isPlaceholder(RPB_MQTT_USERNAME) ||
      isPlaceholder(RPB_MQTT_PASSWORD) || isPlaceholder(RPB_MQTT_CA_CERT) ||
      std::strlen(RPB_DEVICE_ID) == 0) {
    Serial.println("[net] secrets.h still has placeholders; network disabled");
    return;
  }
  if (!startsWith(RPB_MQTT_URI, "mqtts://")) {
    Serial.println("[net] RPB_MQTT_URI must start with mqtts://; network disabled");
    return;
  }
  if (std::strstr(RPB_MQTT_CA_CERT, "BEGIN CERTIFICATE") == nullptr) {
    Serial.println("[net] RPB_MQTT_CA_CERT is not a PEM certificate; network disabled");
    return;
  }

  const std::string root =
      std::string(kTopicRoot) + "/" + std::string(RPB_DEVICE_ID);
  commandTopic_ = root + kTopicSuffixCommand;
  configSetTopic_ = root + kTopicSuffixConfigSet;
  stateTopic_ = root + kTopicSuffixState;
  configTopic_ = root + kTopicSuffixConfig;
  eventTopic_ = root + kTopicSuffixEvent;
  clientId_ = std::string("rpb-") + RPB_DEVICE_ID;

  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  WiFi.begin(RPB_WIFI_SSID, RPB_WIFI_PASSWORD);
  nextWifiAttemptMs_ = millis() + kWifiRetryIntervalMs;
  sntpConfigured_ = false;
  networkEnabled_ = true;
  Serial.printf("[net] device=%s, connecting to Wi-Fi\n", RPB_DEVICE_ID);
#else
  Serial.println(
      "[net] network disabled: copy include/secrets.example.h to secrets.h");
#endif
}

bool App::timeIsValid() const {
  const std::time_t now = std::time(nullptr);
  return now >= static_cast<std::time_t>(kMinimumValidEpoch);
}

std::int64_t App::nowEpochSeconds() const {
  const std::int64_t wallEpoch =
      static_cast<std::int64_t>(std::time(nullptr));
  // A monotonic floor prevents SNTP stepping backwards from making an old
  // command fresh again. It also bounds tombstones to time that has actually
  // already passed. This floor is boot-local and may be reset by the
  // physical `journal clear` maintenance command.
  return wallEpoch > highestEpochSeen_ ? wallEpoch : highestEpochSeen_;
}

void App::loopNetwork() {
  if (!networkEnabled_) return;
  const std::uint32_t nowMs = millis();

  if (WiFi.status() != WL_CONNECTED) {
    // Reconnect attempts can block the calling task briefly. Never start one
    // while the servo is moving or holding a press; finish the mechanical
    // sequence first and let the idle path reconnect.
    if (phase_ == MotionPhase::Idle && reached(nowMs, nextWifiAttemptMs_)) {
      Serial.println("[wifi] not connected; retrying");
      WiFi.begin(RPB_WIFI_SSID, RPB_WIFI_PASSWORD);
      nextWifiAttemptMs_ = nowMs + kWifiRetryIntervalMs;
    }
    return;
  }

  if (!sntpConfigured_) {
    configTime(0, 0, RPB_NTP_SERVER_1, RPB_NTP_SERVER_2, RPB_NTP_SERVER_3);
    sntpConfigured_ = true;
    Serial.println("[time] SNTP started");
  }
  if (!timeIsValid()) {
    return;
  }

  // Client creation/start touches MQTT API internals. Only do it while the
  // actuator is resting; all runtime transport calls live in mqttWorkerLoop.
  if (!mqttStarted_ && phase_ == MotionPhase::Idle) {
    if (inboundQueue_ == nullptr || outboundQueue_ == nullptr) {
      Serial.println("[mqtt] inbound/outbound queue missing; network disabled");
      networkEnabled_ = false;
      return;
    }
    esp_mqtt_client_config_t config = {};
    config.uri = RPB_MQTT_URI;
    config.client_id = clientId_.c_str();
    config.username = RPB_MQTT_USERNAME;
    config.password = RPB_MQTT_PASSWORD;
    config.cert_pem = RPB_MQTT_CA_CERT;
    config.lwt_topic = stateTopic_.c_str();
    config.lwt_msg = kOfflineStateJson;
    config.lwt_msg_len = static_cast<int>(std::strlen(kOfflineStateJson));
    config.lwt_qos = 1;
    config.lwt_retain = 1;
    config.disable_clean_session = 0;
    config.keepalive = static_cast<int>(kMqttKeepAliveSeconds);
    config.disable_auto_reconnect = false;
    config.reconnect_timeout_ms = 5000;
    config.buffer_size = static_cast<int>(kMqttBufferBytes);
    config.out_buffer_size = static_cast<int>(kMqttBufferBytes);
    config.skip_cert_common_name_check = false;
    config.protocol_ver = MQTT_PROTOCOL_V_3_1_1;
    config.network_timeout_ms = 10000;
    config.task_stack = 8192;

    esp_mqtt_client_handle_t client = esp_mqtt_client_init(&config);
    if (client == nullptr) {
      Serial.println("[mqtt] client init failed; network disabled");
      networkEnabled_ = false;
      return;
    }
    const esp_err_t registerResult = esp_mqtt_client_register_event(
        client, MQTT_EVENT_ANY, &App::mqttEventHandler, this);
    if (registerResult != ESP_OK) {
      Serial.printf("[mqtt] event registration failed: %d\n",
                    static_cast<int>(registerResult));
      esp_mqtt_client_destroy(client);
      networkEnabled_ = false;
      return;
    }

    mqttClient_ = client;
    if (mqttWorkerTask_ == nullptr) {
      const BaseType_t taskResult = xTaskCreate(
          &App::mqttWorkerTaskThunk, "rpb_mqtt_worker", 6144, this, 1,
          &mqttWorkerTask_);
      if (taskResult != pdPASS) {
        Serial.println("[mqtt] cannot create publisher task; network disabled");
        mqttClient_ = nullptr;
        esp_mqtt_client_destroy(client);
        networkEnabled_ = false;
        return;
      }
    }

    const esp_err_t startResult = esp_mqtt_client_start(client);
    if (startResult != ESP_OK) {
      Serial.printf("[mqtt] client start failed: %d\n",
                    static_cast<int>(startResult));
      mqttClient_ = nullptr;
      esp_mqtt_client_destroy(client);
      networkEnabled_ = false;
      return;
    }
    mqttStarted_ = true;
    Serial.println("[mqtt] TLS client started");
  }
}

void App::mqttWorkerTaskThunk(void* argument) {
  static_cast<App*>(argument)->mqttWorkerLoop();
}

void App::recordSubscriptionAck(int msgId, bool granted) {
  if (!subscribeRequestInFlight_) return;
  if (commandSubscribeMsgId_ >= 0 && msgId == commandSubscribeMsgId_) {
    commandSubscribeAcked_ = true;
    commandSubscribeGranted_ = granted;
  } else if (configSubscribeMsgId_ >= 0 && msgId == configSubscribeMsgId_) {
    configSubscribeAcked_ = true;
    configSubscribeGranted_ = granted;
  } else {
    // A very fast broker can answer before the worker has stored the returned
    // message id. Keep one early ack; it is consumed immediately after the
    // corresponding id becomes known.
    earlySubscribeMsgId_ = msgId;
    earlySubscribeGranted_ = granted;
    earlySubscribeValid_ = true;
  }
}

void App::consumeEarlySubscriptionAck() {
  if (!earlySubscribeValid_) return;
  const int msgId = earlySubscribeMsgId_;
  const bool granted = earlySubscribeGranted_;
  if (commandSubscribeMsgId_ >= 0 && msgId == commandSubscribeMsgId_) {
    commandSubscribeAcked_ = true;
    commandSubscribeGranted_ = granted;
    earlySubscribeValid_ = false;
  } else if (configSubscribeMsgId_ >= 0 && msgId == configSubscribeMsgId_) {
    configSubscribeAcked_ = true;
    configSubscribeGranted_ = granted;
    earlySubscribeValid_ = false;
  }
}

void App::resolveSubscriptionAttempt() {
  if (!subscribeRequestInFlight_ || !commandSubscribeAcked_ ||
      !configSubscribeAcked_) {
    return;
  }
  subscribeRequestInFlight_ = false;
  if (commandSubscribeGranted_ && configSubscribeGranted_) {
    mqttSubscribed_ = true;
    announcePending_ = true;
    configAnnouncePending_ = true;
    Serial.println("[mqtt] command and config subscriptions confirmed");
  } else {
    mqttSubscribed_ = false;
    nextSubscribeAttemptMs_ = millis() + 10000;
    Serial.println("[mqtt] broker denied or downgraded a subscription; retrying");
  }
}

// Dedicated owner of every runtime MQTT API call that may write to the
// network. The MQTT task holds its recursive API lock for network I/O; even
// esp_mqtt_client_enqueue() takes that lock. Calling either from the
// actuator's loop could therefore stretch a short press into a forced-power-
// off-length hold. This task may block freely: it never owns the servo.
void App::mqttWorkerLoop() {
  for (;;) {
    if (mqttClient_ == nullptr || !mqttConnected_) {
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }

    const std::uint32_t nowMs = millis();
    if (!mqttSubscribed_) {
      resolveSubscriptionAttempt();
      // resolveSubscriptionAttempt() may have just succeeded. Do not start a
      // second request in the same iteration.
      if (!mqttSubscribed_) {
        if (subscribeRequestInFlight_ && reached(nowMs, subscribeDeadlineMs_)) {
          subscribeRequestInFlight_ = false;
          earlySubscribeValid_ = false;
          nextSubscribeAttemptMs_ = nowMs + 5000;
          Serial.println("[mqtt] SUBACK timeout; will retry subscriptions");
        }
        if (!subscribeRequestInFlight_ &&
            reached(nowMs, nextSubscribeAttemptMs_)) {
          commandSubscribeAcked_ = false;
          configSubscribeAcked_ = false;
          commandSubscribeGranted_ = false;
          configSubscribeGranted_ = false;
          commandSubscribeMsgId_ = -1;
          configSubscribeMsgId_ = -1;
          earlySubscribeMsgId_ = -1;
          earlySubscribeGranted_ = false;
          earlySubscribeValid_ = false;
          subscribeRequestInFlight_ = true;
          subscribeDeadlineMs_ = millis() + 5000;
          const int commandResult = esp_mqtt_client_subscribe(
              mqttClient_, commandTopic_.c_str(), 1);
          if (commandResult >= 0) {
            // Store the id before consuming an ack that may already have won a
            // race with this assignment.
            commandSubscribeMsgId_ = commandResult;
            consumeEarlySubscriptionAck();
          }
          int configResult = -1;
          if (mqttConnected_) {
            configResult = esp_mqtt_client_subscribe(
                mqttClient_, configSetTopic_.c_str(), 1);
          }
          if (configResult >= 0) {
            configSubscribeMsgId_ = configResult;
            consumeEarlySubscriptionAck();
          }
          if (mqttConnected_ && commandResult >= 0 && configResult >= 0) {
            consumeEarlySubscriptionAck();
            // Both ids are now known. Any leftover early ack belongs to an old
            // attempt and must not be attributed to the next one.
            earlySubscribeValid_ = false;
            resolveSubscriptionAttempt();
          } else if (mqttConnected_) {
            subscribeRequestInFlight_ = false;
            earlySubscribeValid_ = false;
            nextSubscribeAttemptMs_ = millis() + 5000;
            Serial.println("[mqtt] subscribe request failed; retrying");
          }
        }
      }
    }

    // Drain a bounded batch so subscription maintenance still gets a turn
    // even if a burst of notifications is queued.
    for (int i = 0; i < 8; ++i) {
      QueuedOutbound message;
      if (outboundQueue_ == nullptr ||
          xQueueReceive(outboundQueue_, &message, 0) != pdTRUE) {
        break;
      }
      if (!mqttConnected_ || mqttClient_ == nullptr) {
        // Retained state/config will be announced again after reconnect.
        // Non-retained events are intentionally dropped in this race.
        continue;
      }
      const char* topic = nullptr;
      switch (message.kind) {
        case OutboundKind::State:
          topic = stateTopic_.c_str();
          break;
        case OutboundKind::Config:
          topic = configTopic_.c_str();
          break;
        case OutboundKind::Event:
          topic = eventTopic_.c_str();
          break;
      }
      if (topic == nullptr) continue;
      const int result = esp_mqtt_client_enqueue(
          mqttClient_, topic, message.payload, message.length, 1,
          message.retain ? 1 : 0, true);
      if (result < 0) {
        Serial.printf("[mqtt] outbound queue rejected kind=%u len=%u\n",
                      static_cast<unsigned>(message.kind),
                      static_cast<unsigned>(message.length));
      }
    }

    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

void App::mqttEventHandler(void* handlerArguments, esp_event_base_t,
                           std::int32_t eventId, void* eventData) {
  App* app = static_cast<App*>(handlerArguments);
  if (app == nullptr) return;
  app->onMqttEvent(eventId,
                   static_cast<esp_mqtt_event_handle_t>(eventData));
}

void App::onMqttEvent(std::int32_t eventId,
                      esp_mqtt_event_handle_t event) {
  if (event == nullptr) return;
  switch (eventId) {
    case MQTT_EVENT_CONNECTED:
      resetFragment();
      mqttConnected_ = true;
      mqttSubscribed_ = false;
      announcePending_ = true;
      configAnnouncePending_ = true;
      subscribeRequestInFlight_ = false;
      commandSubscribeAcked_ = false;
      configSubscribeAcked_ = false;
      commandSubscribeGranted_ = false;
      configSubscribeGranted_ = false;
      commandSubscribeMsgId_ = -1;
      configSubscribeMsgId_ = -1;
      subscribeDeadlineMs_ = 0;
      nextSubscribeAttemptMs_ = 0;
      earlySubscribeMsgId_ = -1;
      earlySubscribeGranted_ = false;
      earlySubscribeValid_ = false;
      Serial.println("[mqtt] connected over TLS");
      break;
    case MQTT_EVENT_DISCONNECTED:
      resetFragment();
      mqttConnected_ = false;
      mqttSubscribed_ = false;
      announcePending_ = false;
      configAnnouncePending_ = false;
      subscribeRequestInFlight_ = false;
      commandSubscribeAcked_ = false;
      configSubscribeAcked_ = false;
      commandSubscribeGranted_ = false;
      configSubscribeGranted_ = false;
      commandSubscribeMsgId_ = -1;
      configSubscribeMsgId_ = -1;
      subscribeDeadlineMs_ = 0;
      nextSubscribeAttemptMs_ = 0;
      earlySubscribeMsgId_ = -1;
      earlySubscribeGranted_ = false;
      earlySubscribeValid_ = false;
      Serial.println("[mqtt] disconnected; auto-reconnect active");
      break;
    case MQTT_EVENT_SUBSCRIBED: {
      if (!subscribeRequestInFlight_) break;
      bool granted = event->data != nullptr && event->data_len > 0;
      if (granted) {
        for (int i = 0; i < event->data_len; ++i) {
          // QoS 1 is required so command delivery is acknowledged and
          // retried by MQTT. A downgrade to QoS 0 is treated as a denial.
          if (static_cast<unsigned char>(event->data[i]) != 1) {
            granted = false;
            break;
          }
        }
      }
      recordSubscriptionAck(event->msg_id, granted);
      break;
    }
    case MQTT_EVENT_ERROR: {
      const auto* codes = event->error_handle;
      if (codes != nullptr) {
        Serial.printf("[mqtt] error type=%d mqtt_code=%d tls_flags=0x%x\n",
                      static_cast<int>(codes->error_type),
                      static_cast<int>(codes->connect_return_code),
                      static_cast<unsigned>(codes->esp_tls_cert_verify_flags));
      } else {
        Serial.println("[mqtt] transport error");
      }
      break;
    }
    case MQTT_EVENT_DATA: {
      if (event->data == nullptr || event->data_len <= 0) break;
      if (event->current_data_offset == 0) {
        bool matchesCommand = false;
        bool matchesConfig = false;
        if (event->topic != nullptr && event->topic_len > 0) {
          matchesCommand =
              static_cast<std::size_t>(event->topic_len) ==
                  commandTopic_.size() &&
              std::strncmp(event->topic, commandTopic_.data(),
                           static_cast<std::size_t>(event->topic_len)) == 0;
          matchesConfig =
              static_cast<std::size_t>(event->topic_len) ==
                  configSetTopic_.size() &&
              std::strncmp(event->topic, configSetTopic_.data(),
                           static_cast<std::size_t>(event->topic_len)) == 0;
        }
        if (!matchesCommand && !matchesConfig) break;
        resetFragment();
        fragmentKind_ =
            matchesConfig ? MessageKind::Config : MessageKind::Action;
        fragmentRetained_ = event->retain;
        fragmentDuplicate_ = event->dup;
        fragmentTotal_ = static_cast<std::size_t>(event->total_data_len);
        if (fragmentTotal_ > rpb::kMaxPayloadBytes) {
          fragmentOverflow_ = true;
        }
      }

      const std::size_t offset =
          static_cast<std::size_t>(event->current_data_offset);
      const std::size_t length = static_cast<std::size_t>(event->data_len);
      if (!fragmentOverflow_ &&
          offset + length <= rpb::kMaxPayloadBytes &&
          offset == fragmentLength_) {
        std::memcpy(fragment_ + fragmentLength_, event->data, length);
        fragmentLength_ += length;
      } else {
        fragmentOverflow_ = true;
      }

      const std::size_t total =
          static_cast<std::size_t>(event->total_data_len);
      if (offset + length >= total) {
        if (!fragmentOverflow_ && fragmentLength_ == total &&
            total <= rpb::kMaxPayloadBytes) {
          enqueueMessage(fragmentKind_, fragmentRetained_,
                         fragmentDuplicate_, fragment_, fragmentLength_);
        }
        resetFragment();
      }
      break;
    }
    default:
      break;
  }
}

void App::resetFragment() {
  fragmentLength_ = 0;
  fragmentTotal_ = 0;
  fragmentRetained_ = false;
  fragmentDuplicate_ = false;
  fragmentOverflow_ = false;
  fragment_[0] = '\0';
}

void App::enqueueMessage(MessageKind kind, bool retained, bool duplicate,
                         const char* data, std::size_t length) {
  if (inboundQueue_ == nullptr || data == nullptr ||
      length > rpb::kMaxPayloadBytes) {
    return;
  }
  QueuedMessage message;
  message.kind = kind;
  message.retained = retained;
  message.duplicate = duplicate;
  message.length = static_cast<std::uint16_t>(length);
  std::memcpy(message.data, data, length);
  message.data[length] = '\0';
  if (xQueueSend(inboundQueue_, &message, 0) != pdTRUE) {
    Serial.println("[mqtt] inbound queue full; message dropped");
  }
}

bool App::queueOutbound(OutboundKind kind, const char* payload, bool retain) {
  if (mqttClient_ == nullptr || !mqttConnected_ || payload == nullptr ||
      outboundQueue_ == nullptr) {
    return false;
  }
  // This only copies into a local FreeRTOS queue. Every MQTT API call,
  // including the nominally non-blocking enqueue, happens in mqttWorkerLoop.
  QueuedOutbound message;
  const std::size_t length = std::strlen(payload);
  if (length == 0 || length >= sizeof(message.payload)) return false;
  message.kind = kind;
  message.retain = retain;
  message.length = static_cast<std::uint16_t>(length);
  std::memcpy(message.payload, payload, length);
  message.payload[length] = '\0';
  if (xQueueSend(outboundQueue_, &message, 0) != pdTRUE) {
    Serial.println("[mqtt] local outbound queue full; message dropped");
    return false;
  }
  return true;
}

bool App::publishState(bool ready) {
  JsonDocument document;
  document["v"] = rpb::kProtocolVersion;
  document["online"] = true;
  document["ready"] = ready;
  document["calibrated"] = activeSettings_.calibrated;
  document["force_off_enabled"] = kForceOffEnabled;
  document["fw"] = RPB_FW_VERSION;
  char payload[256] = {};
  const std::size_t length = serializeJson(document, payload, sizeof(payload));
  if (length == 0 || length >= sizeof(payload)) return false;
  return queueOutbound(OutboundKind::State, payload, true);
}

bool App::publishConfig() {
  JsonDocument document;
  document["v"] = rpb::kProtocolVersion;
  document["rev"] = activeSettings_.revision;
  document["rest_deg"] = activeSettings_.restDeciDegrees / 10.0f;
  document["press_deg"] = activeSettings_.pressDeciDegrees / 10.0f;
  document["tap_hold_ms"] = activeSettings_.tapHoldMs;
  if (kForceOffEnabled) {
    document["long_hold_ms"] = activeSettings_.longHoldMs;
  }
  char payload[256] = {};
  const std::size_t length = serializeJson(document, payload, sizeof(payload));
  if (length == 0 || length >= sizeof(payload)) return false;
  return queueOutbound(OutboundKind::Config, payload, true);
}

void App::publishEvent(const char* id, const char* stage,
                       const char* reason) {
  if (id == nullptr || stage == nullptr || !rpb::isValidCommandId(id)) return;
  JsonDocument document;
  document["v"] = rpb::kProtocolVersion;
  document["id"] = id;
  document["stage"] = stage;
  if (reason != nullptr) document["reason"] = reason;
  char payload[192] = {};
  const std::size_t length = serializeJson(document, payload, sizeof(payload));
  if (length == 0 || length >= sizeof(payload)) return;
  const bool published = queueOutbound(OutboundKind::Event, payload, false);
  if (!published) {
    Serial.printf("[mqtt] event not sent id=%s stage=%s\n", id, stage);
  }
}

bool App::isReadyNow() const {
  return activeSettings_.calibrated && !draftDirty_ && !journalFault_ &&
         servo_.isEnabled() && phase_ == MotionPhase::Idle &&
         inboundQueue_ != nullptr && outboundQueue_ != nullptr &&
         networkEnabled_ && WiFi.status() == WL_CONNECTED && timeIsValid() &&
         mqttConnected_ && mqttSubscribed_;
}

bool App::isIdleForNewWork() const {
  return phase_ == MotionPhase::Idle;
}

void App::loopStateAnnouncements() {
  if (mqttClient_ == nullptr) return;
  if (!mqttConnected_) {
    hasPublishedState_ = false;
    return;
  }

  const bool ready = isReadyNow();
  const bool calibration = activeSettings_.calibrated;
  const bool changed =
      announcePending_ || statePublishFailed_ || !hasPublishedState_ ||
      ready != lastPublishedReady_ ||
      calibration != lastPublishedCalibrated_;
  if (changed) {
    if (publishState(ready)) {
      hasPublishedState_ = true;
      lastPublishedReady_ = ready;
      lastPublishedCalibrated_ = calibration;
      statePublishFailed_ = false;
      announcePending_ = false;
    } else {
      statePublishFailed_ = true;
    }
  }

  if (configAnnouncePending_ && publishConfig()) {
    configAnnouncePending_ = false;
  }
}

// ---------------------------------------------------------------------------
// Command handling and persistent idempotence
// ---------------------------------------------------------------------------

bool App::persistJournal() {
  const bool saved = storage_.saveJournal(journal_);
  if (!saved) Serial.println("[storage] journal write failed");
  return saved;
}

void App::copyId(char* destination, const char* source) {
  if (destination == nullptr) return;
  if (source == nullptr) {
    destination[0] = '\0';
    return;
  }
  std::strncpy(destination, source, rpb::kMaxCommandIdLength);
  destination[rpb::kMaxCommandIdLength] = '\0';
}

bool App::beginJournalCommand(rpb::CommandKind kind, const char* id,
                              std::int64_t exp, std::int64_t nowEpoch) {
  rpb::JournalEntry entry;
  copyId(entry.id, id);
  entry.kind = kind;
  entry.status = rpb::CommandStatus::Started;
  entry.reason = rpb::Reason::None;
  entry.expiresAt = static_cast<std::uint32_t>(exp);
  entry.updatedAt = static_cast<std::uint32_t>(nowEpoch);
  if (!journal_.add(entry)) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::Capacity));
    return false;
  }
  if (!persistJournal()) {
    rpb::JournalEntry* stored = journal_.find(id);
    if (stored != nullptr) {
      stored->status = rpb::CommandStatus::Rejected;
      stored->reason = rpb::Reason::StorageError;
      stored->updatedAt = static_cast<std::uint32_t>(nowEpoch);
      persistJournal();
    }
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::StorageError));
    return false;
  }
  return true;
}

void App::recordRejected(rpb::CommandKind kind, const char* id,
                         std::int64_t exp, std::int64_t nowEpoch,
                         rpb::Reason reason) {
  rpb::JournalEntry entry;
  copyId(entry.id, id);
  entry.kind = kind;
  entry.status = rpb::CommandStatus::Rejected;
  entry.reason = reason;
  entry.expiresAt = static_cast<std::uint32_t>(exp);
  entry.updatedAt = static_cast<std::uint32_t>(nowEpoch);
  if (!journal_.add(entry)) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::Capacity));
    return;
  }
  if (!persistJournal()) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::StorageError));
    return;
  }
  publishEvent(id, "rejected", rpb::reasonName(reason));
}

void App::markJournalDone(const char* id, std::int64_t nowEpoch) {
  rpb::JournalEntry* entry = journal_.find(id);
  if (entry == nullptr) {
    Serial.println("[storage] completed command missing from journal");
    return;
  }
  entry->status = rpb::CommandStatus::Done;
  entry->reason = rpb::Reason::None;
  entry->updatedAt = static_cast<std::uint32_t>(nowEpoch);
  if (!persistJournal()) {
    Serial.println("[storage] action completed but done state was not saved");
  }
}

void App::markJournalRejected(const char* id, std::int64_t nowEpoch,
                              rpb::Reason reason) {
  rpb::JournalEntry* entry = journal_.find(id);
  if (entry == nullptr) return;
  entry->status = rpb::CommandStatus::Rejected;
  entry->reason = reason;
  entry->updatedAt = static_cast<std::uint32_t>(nowEpoch);
  if (!persistJournal()) {
    Serial.println("[storage] could not persist rejected command state");
  }
}

void App::respondKnown(const rpb::JournalEntry& entry) {
  switch (entry.status) {
    case rpb::CommandStatus::Started:
      if (currentCommandActive_ &&
          std::strcmp(currentCommandId_, entry.id) == 0) {
        publishEvent(entry.id, "accepted");
      } else {
        rpb::JournalEntry* stored = journal_.find(entry.id);
        if (stored != nullptr) {
          stored->status = rpb::CommandStatus::Unknown;
          stored->reason = rpb::Reason::None;
          stored->updatedAt =
              static_cast<std::uint32_t>(nowEpochSeconds());
          persistJournal();
        }
        publishEvent(entry.id, "unknown");
      }
      break;
    case rpb::CommandStatus::Done:
      publishEvent(entry.id, "done");
      break;
    case rpb::CommandStatus::Rejected:
      publishEvent(entry.id, "rejected", rpb::reasonName(entry.reason));
      break;
    case rpb::CommandStatus::Unknown:
      publishEvent(entry.id, "unknown");
      break;
  }
}

void App::handleInbound(const QueuedMessage& message) {
  if (message.length == 0) return;

  rpb::ActionCommand action;
  rpb::ConfigCommand config;
  rpb::ProtocolError parseError = rpb::ProtocolError::Malformed;
  bool parsed = false;
  if (message.kind == MessageKind::Action) {
    parsed = rpb::parseActionCommand(message.data, message.length, action,
                                     parseError);
  } else {
    parsed = rpb::parseConfigCommand(message.data, message.length, config,
                                     parseError);
  }

  const bool hasId =
      message.kind == MessageKind::Action ? action.hasId : config.hasId;
  const char* id =
      message.kind == MessageKind::Action ? action.id : config.id;
  const bool hasExp =
      message.kind == MessageKind::Action ? action.hasExp : config.hasExp;
  const std::int64_t exp =
      message.kind == MessageKind::Action ? action.exp : config.exp;
  const std::int64_t nowEpoch = nowEpochSeconds();
  const bool clockValid = timeIsValid();

  if (clockValid && !currentCommandActive_) {
    journal_.prune(static_cast<std::uint32_t>(nowEpoch));
  }

  if (!hasId) {
    Serial.printf("[cmd] malformed message rejected (%s)\n",
                  rpb::protocolErrorName(parseError));
    return;
  }

  if (message.retained) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::Retained));
    return;
  }

  // Replayed IDs are answered from the journal before any other validation.
  // An old command can therefore recover its result, but can never move the
  // servo again, even if it now looks expired or is no longer otherwise valid.
  if (const rpb::JournalEntry* known = journal_.find(id)) {
    respondKnown(*known);
    return;
  }

  if (!parsed) {
    Serial.printf("[cmd] rejected id=%s (%s)\n", id,
                  rpb::protocolErrorName(parseError));
    if (clockValid && hasExp) {
      const rpb::ProtocolError timeError =
          rpb::checkCommandTime(exp, nowEpoch);
      if (timeError == rpb::ProtocolError::None) {
        if (journalFault_) {
          publishEvent(id, "rejected",
                       rpb::reasonName(rpb::Reason::StorageError));
          return;
        }
        recordRejected(message.kind == MessageKind::Action
                           ? rpb::CommandKind::Action
                           : rpb::CommandKind::Config,
                       id, exp, nowEpoch, rpb::Reason::InvalidRequest);
      } else {
        publishEvent(id, "rejected",
                     exp <= nowEpoch ? "expired" : "time_invalid");
      }
    } else {
      publishEvent(id, "rejected", reasonForProtocolError(parseError));
    }
    return;
  }

  if (!clockValid) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::TimeInvalid));
    return;
  }
  if (rpb::checkCommandTime(exp, nowEpoch) != rpb::ProtocolError::None) {
    publishEvent(id, "rejected",
                 exp <= nowEpoch ? "expired" : "time_invalid");
    return;
  }
  if (journalFault_) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::StorageError));
    return;
  }
  if (journal_.size() >= rpb::kMaxJournalEntries) {
    publishEvent(id, "rejected", rpb::reasonName(rpb::Reason::Capacity));
    return;
  }

  if (message.kind == MessageKind::Action) {
    handleAction(action, nowEpoch);
  } else {
    handleConfig(config, nowEpoch);
  }
}

void App::handleAction(const rpb::ActionCommand& command,
                       std::int64_t nowEpoch) {
  if (command.action == rpb::Action::ForceOff && !kForceOffEnabled) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::UnsupportedAction);
    return;
  }
  if (!activeSettings_.calibrated) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::Uncalibrated);
    return;
  }
  if (!servo_.isEnabled()) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::NotReady);
    return;
  }
  if (draftDirty_) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::LocalEditPending);
    return;
  }
  if (phase_ == MotionPhase::Cooldown) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::Cooldown);
    return;
  }
  if (phase_ != MotionPhase::Idle || currentCommandActive_) {
    recordRejected(rpb::CommandKind::Action, command.id, command.exp,
                   nowEpoch, rpb::Reason::Busy);
    return;
  }

  if (!beginJournalCommand(rpb::CommandKind::Action, command.id, command.exp,
                           nowEpoch)) {
    return;
  }
  publishEvent(command.id, "accepted");

  copyId(currentCommandId_, command.id);
  currentCommandKind_ = rpb::CommandKind::Action;
  currentCommandActive_ = true;
  purpose_ = command.action == rpb::Action::ForceOff ? MotionPurpose::ForceOff
                                                    : MotionPurpose::Tap;
  const std::uint16_t restUs =
      rpb::angleToPulseUs(activeSettings_.restDeciDegrees, activeSettings_);
  const std::uint16_t pressUs =
      rpb::angleToPulseUs(activeSettings_.pressDeciDegrees, activeSettings_);
  const std::uint32_t holdMs =
      command.action == rpb::Action::ForceOff
          ? static_cast<std::uint32_t>(activeSettings_.longHoldMs)
          : static_cast<std::uint32_t>(activeSettings_.tapHoldMs);
  startMoveToPress(restUs, pressUs, holdMs, purpose_);
}

void App::handleConfig(const rpb::ConfigCommand& command,
                       std::int64_t nowEpoch) {
  rpb::SettingsError settingsError = rpb::SettingsError::None;
  if (!rpb::validateUpdate(command.update, kForceOffEnabled,
                           &settingsError)) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, journalReasonForSettingsError(settingsError));
    return;
  }
  if (command.baseRevision != activeSettings_.revision) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, rpb::Reason::StaleRevision);
    return;
  }
  // A fresh, uncalibrated device must be configurable from the web so the
  // first rest/press angles can be tried and saved there. The actuator is
  // still off until this save succeeds; only the LEDC peripheral itself must
  // be healthy. Action commands remain blocked until calibrated and ready.
  if (!servo_.isReady()) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, rpb::Reason::NotReady);
    return;
  }
  if (draftDirty_) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, rpb::Reason::LocalEditPending);
    return;
  }
  if (phase_ == MotionPhase::Cooldown) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, rpb::Reason::Cooldown);
    return;
  }
  if (phase_ != MotionPhase::Idle || currentCommandActive_) {
    recordRejected(rpb::CommandKind::Config, command.id, command.exp,
                   nowEpoch, rpb::Reason::Busy);
    return;
  }

  if (!beginJournalCommand(rpb::CommandKind::Config, command.id, command.exp,
                           nowEpoch)) {
    return;
  }
  publishEvent(command.id, "accepted");

  rpb::Settings candidate = activeSettings_;
  if (!rpb::applyUpdate(candidate, command.update)) {
    markJournalRejected(command.id, nowEpoch, rpb::Reason::InvalidSettings);
    publishEvent(command.id, "rejected",
                 rpb::reasonName(rpb::Reason::InvalidSettings));
    return;
  }
  const int oldRest = activeSettings_.restDeciDegrees;
  candidate.calibrated = true;
  candidate.revision = nextRevision();
  if (!storage_.saveSettings(candidate)) {
    markJournalRejected(command.id, nowEpoch, rpb::Reason::StorageError);
    publishEvent(command.id, "rejected",
                 rpb::reasonName(rpb::Reason::StorageError));
    return;
  }

  const bool servoWasEnabled = servo_.isEnabled();
  const std::uint16_t oldPulse = servo_.currentPulseUs();
  activeSettings_ = candidate;
  draftSettings_ = candidate;
  draftDirty_ = false;
  configAnnouncePending_ = true;
  const std::uint16_t restUs =
      rpb::angleToPulseUs(activeSettings_.restDeciDegrees, activeSettings_);
  const bool restChanged = oldRest != activeSettings_.restDeciDegrees;

  if (!servoWasEnabled) {
    // Initial calibration: there was no PWM output while uncalibrated. This
    // save enables the output at the chosen rest angle.
    servo_.enable(restUs);
    if (!servo_.isEnabled()) {
      Serial.println("[servo] calibrated but PWM output could not be enabled");
    }
    markJournalDone(command.id, nowEpoch);
    publishEvent(command.id, "done");
  } else if (restChanged && oldPulse != restUs) {
    copyId(currentCommandId_, command.id);
    currentCommandKind_ = rpb::CommandKind::Config;
    currentCommandActive_ = true;
    motionRestUs_ = restUs;
    motionPressUs_ = restUs;
    startMoveToRest(oldPulse, restUs, MotionPurpose::ConfigHome);
  } else {
    markJournalDone(command.id, nowEpoch);
    publishEvent(command.id, "done");
  }
}

std::uint32_t App::nextRevision() const {
  if (activeSettings_.revision == 0xFFFFFFFFUL) return 1;
  return activeSettings_.revision + 1;
}

// ---------------------------------------------------------------------------
// Motion state machine
// ---------------------------------------------------------------------------

void App::startMoveToPress(std::uint16_t restUs, std::uint16_t pressUs,
                           std::uint32_t holdMs, MotionPurpose purpose) {
  motionRestUs_ = restUs;
  motionPressUs_ = pressUs;
  motionHoldMs_ = holdMs;
  purpose_ = purpose;
  phase_ = MotionPhase::MoveToPress;
  segmentFromUs_ = restUs;
  segmentToUs_ = pressUs;
  segmentDurationMs_ = kMoveDurationMs;
  segmentStartedAtMs_ = millis();
  lastMotionWriteMs_ = 0;
  servo_.writePulseUs(restUs);
}

void App::startMoveToRest(std::uint16_t fromUs, std::uint16_t toUs,
                          MotionPurpose purpose) {
  purpose_ = purpose;
  phase_ = MotionPhase::MoveToRest;
  segmentFromUs_ = fromUs;
  segmentToUs_ = toUs;
  segmentDurationMs_ = kMoveDurationMs;
  segmentStartedAtMs_ = millis();
  lastMotionWriteMs_ = 0;
  servo_.writePulseUs(fromUs);
}

void App::loopMotion() {
  if (phase_ == MotionPhase::Idle) return;
  const std::uint32_t nowMs = millis();

  if (phase_ == MotionPhase::HoldPress) {
    if (reached(nowMs, holdUntilMs_)) {
      startMoveToRest(motionPressUs_, motionRestUs_, purpose_);
    }
    return;
  }
  if (phase_ == MotionPhase::Cooldown) {
    if (reached(nowMs, cooldownUntilMs_)) {
      phase_ = MotionPhase::Idle;
      purpose_ = MotionPurpose::None;
    }
    return;
  }

  if (phase_ != MotionPhase::MoveToPress &&
      phase_ != MotionPhase::MoveToRest) {
    return;
  }

  if (nowMs == lastMotionWriteMs_) return;
  lastMotionWriteMs_ = nowMs;
  const std::uint32_t elapsedMs = nowMs - segmentStartedAtMs_;
  if (elapsedMs >= segmentDurationMs_) {
    servo_.writePulseUs(segmentToUs_);
    if (phase_ == MotionPhase::MoveToPress) {
      phase_ = MotionPhase::HoldPress;
      holdUntilMs_ = nowMs + motionHoldMs_;
      servo_.writePulseUs(motionPressUs_);
    } else {
      finishMotion(nowMs);
    }
    return;
  }

  const std::int32_t from = segmentFromUs_;
  const std::int32_t to = segmentToUs_;
  const std::int32_t delta = to - from;
  const std::int32_t offset = static_cast<std::int32_t>(
      (static_cast<std::int64_t>(delta) * elapsedMs) / segmentDurationMs_);
  servo_.writePulseUs(static_cast<std::uint16_t>(from + offset));
}

void App::finishMotion(std::uint32_t nowMs) {
  servo_.writePulseUs(segmentToUs_);
  const MotionPurpose completed = purpose_;
  if (completed == MotionPurpose::Tap ||
      completed == MotionPurpose::ForceOff) {
    finishActionAtRest(nowMs);
  } else if (completed == MotionPurpose::ConfigHome) {
    markJournalDone(currentCommandId_, nowEpochSeconds());
    publishEvent(currentCommandId_, "done");
    currentCommandActive_ = false;
    currentCommandId_[0] = '\0';
    purpose_ = MotionPurpose::None;
    phase_ = MotionPhase::Idle;
  } else if (completed == MotionPurpose::PreviewToPress) {
    startMoveToPress(motionRestUs_, motionPressUs_, motionHoldMs_,
                     MotionPurpose::PreviewPress);
  } else {
    finishPreviewOrLocalHome(completed);
    if (completed == MotionPurpose::PreviewPress) {
      phase_ = MotionPhase::Cooldown;
      cooldownUntilMs_ = nowMs + kCooldownMs;
    }
  }
}

void App::finishActionAtRest(std::uint32_t nowMs) {
  markJournalDone(currentCommandId_, nowEpochSeconds());
  publishEvent(currentCommandId_, "done");
  currentCommandActive_ = false;
  currentCommandId_[0] = '\0';
  cooldownUntilMs_ = nowMs + kCooldownMs;
  phase_ = MotionPhase::Cooldown;
  purpose_ = MotionPurpose::None;
}

void App::finishPreviewOrLocalHome(MotionPurpose) {
  purpose_ = MotionPurpose::None;
  phase_ = MotionPhase::Idle;
}

void App::loopInbound() {
  if (inboundQueue_ == nullptr) return;
  QueuedMessage message;
  while (xQueueReceive(inboundQueue_, &message, 0) == pdTRUE) {
    handleInbound(message);
  }
}

// ---------------------------------------------------------------------------
// USB serial calibration console
// ---------------------------------------------------------------------------

void App::printBanner() {
  Serial.println("==================================================");
  Serial.printf(" Remote Power Button firmware %s\n", RPB_FW_VERSION);
  Serial.printf(" ESP32-C3 SuperMini, servo PWM GPIO%u\n",
                static_cast<unsigned>(kServoGpio));
  Serial.printf(" Force-off action: %s\n",
                kForceOffEnabled ? "enabled" : "disabled");
  Serial.println(" USB serial local calibration only; type 'help'");
  Serial.println("==================================================");
}

void App::printHelp() {
  Serial.println("Commands:");
  Serial.println("  help                     show this help");
  Serial.println("  status                   runtime and network state");
  Serial.println("  show                     active, device and draft settings");
  Serial.println("  set rest <deg>           stage rest angle (0..180, step 0.5)");
  Serial.println("  set press <deg>          stage press angle (0..180, step 0.5)");
  Serial.println("  set hold <ms>            stage tap hold (50..2000 ms)");
  if (kForceOffEnabled) {
    Serial.println("  set long <ms>            stage force-off hold (4000..10000 ms)");
  }
  Serial.println("  set pwm <min> <max>      stage PWM endpoints (500..2500 us)");
  Serial.println("  preview rest             move to staged rest angle");
  Serial.println("  preview press [ms]       staged press then automatic return");
  Serial.println("  save                     validate, persist and mark calibrated");
  Serial.println("  discard                  discard staged settings and return home");
  Serial.println("  journal clear            clear command journal (maintenance)");
  Serial.println();
  Serial.println("The PC power button is physical: preview/test moves may press it.");
  Serial.println("Remote MQTT commands and settings are disabled while staged.");
}

void App::printStatus() {
  const bool wifiUp =
      networkEnabled_ && WiFi.status() == WL_CONNECTED;
  Serial.printf(
      "[status] fw=%s calibrated=%s rev=%lu phase=%s draft_dirty=%s "
      "journal=%u fault=%s\n",
      RPB_FW_VERSION, activeSettings_.calibrated ? "yes" : "no",
      static_cast<unsigned long>(activeSettings_.revision),
      motionPhaseName(static_cast<int>(phase_)),
      draftDirty_ ? "yes" : "no", static_cast<unsigned>(journal_.size()),
      journalFault_ ? "yes" : "no");
  Serial.printf(
      "[status] wifi=%s time=%s mqtt_connected=%s mqtt_subscribed=%s "
      "servo=%s pulse=%u us\n",
      networkEnabled_ ? (wifiUp ? "up" : "down") : "disabled",
      timeIsValid() ? "valid" : "waiting", mqttConnected_ ? "yes" : "no",
      mqttSubscribed_ ? "yes" : "no", servo_.isEnabled() ? "on" : "off",
      static_cast<unsigned>(servo_.currentPulseUs()));
  Serial.printf("[status] ready=%s uptime=%lu ms\n",
                isReadyNow() ? "yes" : "no",
                static_cast<unsigned long>(millis()));
}

void App::printSettings() {
  auto printOne = [](const char* label, const rpb::Settings& settings) {
    Serial.printf(
        "[%s] rest=%.1f press=%.1f hold=%u ms long=%u ms pwm=%u..%u us "
        "calibrated=%s rev=%lu\n",
        label, settings.restDeciDegrees / 10.0f,
        settings.pressDeciDegrees / 10.0f,
        static_cast<unsigned>(settings.tapHoldMs),
        static_cast<unsigned>(settings.longHoldMs),
        static_cast<unsigned>(settings.pwmMinUs),
        static_cast<unsigned>(settings.pwmMaxUs),
        settings.calibrated ? "yes" : "no",
        static_cast<unsigned long>(settings.revision));
  };
  printOne("active", activeSettings_);
  if (draftDirty_) printOne("draft", draftSettings_);
  Serial.printf("[show] force_off_enabled=%s\n",
                kForceOffEnabled ? "true" : "false");
  Serial.println(
      "Staged values do not drive the servo until preview or save.");
}

bool App::parseUnsigned(const char* text, std::uint32_t maxValue,
                        std::uint32_t& value) {
  if (text == nullptr || text[0] == '\0' || text[0] == '-') return false;
  errno = 0;
  char* end = nullptr;
  const unsigned long parsed = std::strtoul(text, &end, 10);
  if (errno != 0 || end == text || end == nullptr || *end != '\0' ||
      parsed > maxValue) {
    return false;
  }
  value = static_cast<std::uint32_t>(parsed);
  return true;
}

bool App::parseAngle(const char* text, int& deciDegrees) {
  if (text == nullptr || text[0] == '\0') return false;
  errno = 0;
  char* end = nullptr;
  const double degrees = std::strtod(text, &end);
  if (errno != 0 || end == text || end == nullptr || *end != '\0' ||
      !std::isfinite(degrees)) {
    return false;
  }
  const double scaled = degrees * 10.0;
  const double rounded = std::nearbyint(scaled);
  if (std::fabs(scaled - rounded) > 1e-6) return false;
  if (rounded < 0.0 || rounded > rpb::kMaxAngleDeciDegrees) return false;
  deciDegrees = static_cast<int>(rounded);
  return true;
}

bool App::requireIdleForLocalCommand(const char* name) {
  if (phase_ == MotionPhase::Idle && !currentCommandActive_) return true;
  Serial.printf("[local] %s rejected: device is %s; wait for idle\n", name,
                motionPhaseName(static_cast<int>(phase_)));
  return false;
}

void App::previewRest() {
  if (!requireIdleForLocalCommand("preview rest")) return;
  rpb::SettingsError error = rpb::SettingsError::None;
  if (!rpb::validateSettings(draftSettings_, &error)) {
    Serial.printf("[local] invalid staged settings: %s\n",
                  rpb::settingsErrorName(error));
    return;
  }
  const std::uint16_t restUs =
      rpb::angleToPulseUs(draftSettings_.restDeciDegrees, draftSettings_);
  if (!servo_.isEnabled()) {
    servo_.enable(restUs);
    if (!servo_.isEnabled()) {
      Serial.println("[local] servo output could not be enabled");
      return;
    }
    Serial.printf("[local] servo enabled at rest %u us\n",
                  static_cast<unsigned>(restUs));
  } else if (servo_.currentPulseUs() != restUs) {
    startMoveToRest(servo_.currentPulseUs(), restUs,
                    MotionPurpose::LocalRest);
    Serial.printf("[local] moving to staged rest angle %.1f deg\n",
                  draftSettings_.restDeciDegrees / 10.0f);
  } else {
    Serial.println("[local] already at staged rest angle");
  }
  printSettings();
}

void App::previewPress(std::uint32_t holdMs) {
  if (!requireIdleForLocalCommand("preview press")) return;
  if (holdMs < kMinPreviewHoldMs || holdMs > kMaxPreviewHoldMs) {
    Serial.printf("[local] preview hold must be %u..%u ms\n",
                  static_cast<unsigned>(kMinPreviewHoldMs),
                  static_cast<unsigned>(kMaxPreviewHoldMs));
    return;
  }
  rpb::SettingsError error = rpb::SettingsError::None;
  if (!rpb::validateSettings(draftSettings_, &error)) {
    Serial.printf("[local] invalid staged settings: %s\n",
                  rpb::settingsErrorName(error));
    return;
  }
  const std::uint16_t restUs =
      rpb::angleToPulseUs(draftSettings_.restDeciDegrees, draftSettings_);
  const std::uint16_t pressUs =
      rpb::angleToPulseUs(draftSettings_.pressDeciDegrees, draftSettings_);

  Serial.printf("[local] preview press %.1f deg for %u ms; auto-return\n",
                draftSettings_.pressDeciDegrees / 10.0f,
                static_cast<unsigned>(holdMs));
  if (!servo_.isEnabled()) {
    servo_.enable(restUs);
    if (!servo_.isEnabled()) {
      Serial.println("[local] servo output could not be enabled");
      return;
    }
    startMoveToPress(restUs, pressUs, holdMs, MotionPurpose::PreviewPress);
  } else if (servo_.currentPulseUs() != restUs) {
    motionRestUs_ = restUs;
    motionPressUs_ = pressUs;
    motionHoldMs_ = holdMs;
    startMoveToRest(servo_.currentPulseUs(), restUs,
                    MotionPurpose::PreviewToPress);
  } else {
    startMoveToPress(restUs, pressUs, holdMs, MotionPurpose::PreviewPress);
  }
}

void App::saveDraft() {
  if (!requireIdleForLocalCommand("save")) return;
  rpb::Settings candidate = draftSettings_;
  rpb::SettingsError error = rpb::SettingsError::None;
  if (!rpb::validateSettings(candidate, &error)) {
    Serial.printf("[local] save rejected: %s\n",
                  rpb::settingsErrorName(error));
    return;
  }
  candidate.calibrated = true;
  candidate.revision = nextRevision();
  if (!storage_.saveSettings(candidate)) {
    Serial.println("[local] save failed; active settings unchanged");
    return;
  }

  activeSettings_ = candidate;
  draftSettings_ = candidate;
  draftDirty_ = false;
  configAnnouncePending_ = true;
  Serial.printf("[local] saved rev=%lu; device is calibrated\n",
                static_cast<unsigned long>(activeSettings_.revision));

  const std::uint16_t restUs =
      rpb::angleToPulseUs(activeSettings_.restDeciDegrees, activeSettings_);
  if (!servo_.isEnabled()) {
    servo_.enable(restUs);
    if (!servo_.isEnabled()) {
      Serial.println("[local] servo output could not be enabled");
    }
  } else if (servo_.currentPulseUs() != restUs) {
    startMoveToRest(servo_.currentPulseUs(), restUs,
                    MotionPurpose::LocalRest);
  }
  printSettings();
}

void App::discardDraft() {
  if (!requireIdleForLocalCommand("discard")) return;
  if (!draftDirty_) {
    if (!activeSettings_.calibrated && servo_.isEnabled()) {
      servo_.disable();
      Serial.println(
          "[local] no staged changes; uncalibrated servo output released");
      return;
    }
    Serial.println("[local] no staged changes to discard");
    return;
  }
  draftSettings_ = activeSettings_;
  draftDirty_ = false;
  Serial.println("[local] staged changes discarded");
  if (!activeSettings_.calibrated) {
    servo_.disable();
    Serial.println("[local] still uncalibrated; servo output released");
    return;
  }
  if (servo_.isEnabled()) {
    const std::uint16_t restUs =
        rpb::angleToPulseUs(activeSettings_.restDeciDegrees, activeSettings_);
    if (servo_.currentPulseUs() != restUs) {
      startMoveToRest(servo_.currentPulseUs(), restUs,
                      MotionPurpose::LocalRest);
    }
  }
}

void App::resetJournalFromSerial() {
  if (!requireIdleForLocalCommand("journal clear")) return;
  journal_.clear();
  if (!persistJournal()) {
    journalFault_ = true;
    Serial.println("[local] journal clear failed; remote commands stay disabled");
    return;
  }
  journalFault_ = false;
  // Clearing the journal is a physical maintenance operation that discards
  // all idempotence history. Reset the boot-local time floor as well, so a
  // previous erroneous future SNTP sample cannot keep rejecting fresh
  // commands until the wall clock catches up.
  highestEpochSeen_ = timeIsValid()
                          ? static_cast<std::int64_t>(std::time(nullptr))
                          : 0;
  Serial.println("[local] command journal cleared; remote commands re-enabled");
}

void App::processSerialLine(char* line) {
  char* save = nullptr;
  char* first = strtok_r(line, " \t", &save);
  if (first == nullptr) return;

  if (std::strcmp(first, "help") == 0) {
    printHelp();
    return;
  }
  if (std::strcmp(first, "status") == 0) {
    printStatus();
    return;
  }
  if (std::strcmp(first, "show") == 0) {
    printSettings();
    return;
  }
  if (std::strcmp(first, "save") == 0) {
    saveDraft();
    return;
  }
  if (std::strcmp(first, "discard") == 0) {
    discardDraft();
    return;
  }
  if (std::strcmp(first, "journal") == 0) {
    char* action = strtok_r(nullptr, " \t", &save);
    if (action != nullptr && std::strcmp(action, "clear") == 0) {
      resetJournalFromSerial();
    } else {
      Serial.println("Usage: journal clear");
    }
    return;
  }
  if (std::strcmp(first, "preview") == 0) {
    char* target = strtok_r(nullptr, " \t", &save);
    if (target == nullptr) {
      Serial.println("Usage: preview rest | preview press [ms]");
      return;
    }
    if (std::strcmp(target, "rest") == 0) {
      previewRest();
      return;
    }
    if (std::strcmp(target, "press") == 0) {
      std::uint32_t holdMs = draftSettings_.tapHoldMs;
      char* value = strtok_r(nullptr, " \t", &save);
      if (value != nullptr &&
          !parseUnsigned(value, kMaxPreviewHoldMs, holdMs)) {
        Serial.println("[local] invalid preview hold time");
        return;
      }
      previewPress(holdMs);
      return;
    }
    Serial.println("Usage: preview rest | preview press [ms]");
    return;
  }
  if (std::strcmp(first, "set") == 0) {
    if (!requireIdleForLocalCommand("set")) return;
    char* field = strtok_r(nullptr, " \t", &save);
    if (field == nullptr) {
      Serial.println("Usage: set rest|press|hold|long|pwm ...");
      return;
    }
    if (std::strcmp(field, "rest") == 0 ||
        std::strcmp(field, "press") == 0) {
      char* value = strtok_r(nullptr, " \t", &save);
      int degrees = 0;
      if (value == nullptr || !parseAngle(value, degrees) ||
          degrees % rpb::kAngleStepDeciDegrees != 0) {
        Serial.println(
            "[local] angle must be 0..180 with at most one decimal and 0.5 step");
        return;
      }
      if (field[0] == 'r') {
        draftSettings_.restDeciDegrees = degrees;
      } else {
        draftSettings_.pressDeciDegrees = degrees;
      }
      draftDirty_ = true;
      Serial.printf("[local] staged %s=%.1f; not applied yet\n", field,
                    degrees / 10.0f);
      printSettings();
      return;
    }
    if (std::strcmp(field, "hold") == 0) {
      char* value = strtok_r(nullptr, " \t", &save);
      std::uint32_t holdMs = 0;
      if (value == nullptr ||
          !parseUnsigned(value, rpb::kMaxTapHoldMs, holdMs) ||
          holdMs < rpb::kMinTapHoldMs) {
        Serial.printf("[local] tap hold must be %u..%u ms\n",
                      static_cast<unsigned>(rpb::kMinTapHoldMs),
                      static_cast<unsigned>(rpb::kMaxTapHoldMs));
        return;
      }
      draftSettings_.tapHoldMs = static_cast<std::uint16_t>(holdMs);
      draftDirty_ = true;
      Serial.printf("[local] staged hold=%u ms; not applied yet\n",
                    static_cast<unsigned>(holdMs));
      return;
    }
    if (std::strcmp(field, "long") == 0) {
      if (!kForceOffEnabled) {
        Serial.println("[local] force-off is disabled in this firmware build");
        return;
      }
      char* value = strtok_r(nullptr, " \t", &save);
      std::uint32_t holdMs = 0;
      if (value == nullptr ||
          !parseUnsigned(value, rpb::kMaxLongHoldMs, holdMs) ||
          holdMs < rpb::kMinLongHoldMs) {
        Serial.printf("[local] long hold must be %u..%u ms\n",
                      static_cast<unsigned>(rpb::kMinLongHoldMs),
                      static_cast<unsigned>(rpb::kMaxLongHoldMs));
        return;
      }
      draftSettings_.longHoldMs = static_cast<std::uint16_t>(holdMs);
      draftDirty_ = true;
      Serial.printf("[local] staged long hold=%u ms; not applied yet\n",
                    static_cast<unsigned>(holdMs));
      return;
    }
    if (std::strcmp(field, "pwm") == 0) {
      char* minText = strtok_r(nullptr, " \t", &save);
      char* maxText = strtok_r(nullptr, " \t", &save);
      std::uint32_t minUs = 0;
      std::uint32_t maxUs = 0;
      if (minText == nullptr || maxText == nullptr ||
          !parseUnsigned(minText, rpb::kMaxPwmEndpointUs, minUs) ||
          !parseUnsigned(maxText, rpb::kMaxPwmEndpointUs, maxUs) ||
          minUs < rpb::kMinPwmEndpointUs ||
          maxUs <= minUs || (maxUs - minUs) < rpb::kMinPwmSpanUs) {
        Serial.printf(
            "[local] PWM endpoints must be %u..%u us, max>min, span>=%u us\n",
            static_cast<unsigned>(rpb::kMinPwmEndpointUs),
            static_cast<unsigned>(rpb::kMaxPwmEndpointUs),
            static_cast<unsigned>(rpb::kMinPwmSpanUs));
        return;
      }
      draftSettings_.pwmMinUs = static_cast<std::uint16_t>(minUs);
      draftSettings_.pwmMaxUs = static_cast<std::uint16_t>(maxUs);
      draftDirty_ = true;
      Serial.printf("[local] staged PWM endpoints=%u..%u us; not applied yet\n",
                    static_cast<unsigned>(minUs), static_cast<unsigned>(maxUs));
      return;
    }
    Serial.println("Usage: set rest|press|hold|long|pwm ...");
    return;
  }
  Serial.println("[local] unknown command; type 'help'");
}

void App::loopSerial() {
  while (Serial.available() > 0) {
    const int value = Serial.read();
    if (value < 0) break;
    const char c = static_cast<char>(value);
    if (c == '\r') continue;
    if (c == '\n') {
      if (serialOverflow_) {
        Serial.println("[local] line too long; discarded");
      } else {
        serialLine_[serialLineLength_] = '\0';
        if (serialLineLength_ > 0) processSerialLine(serialLine_);
      }
      serialLineLength_ = 0;
      serialOverflow_ = false;
      serialLine_[0] = '\0';
      Serial.print("> ");
      continue;
    }
    if (c == '\b' || c == 0x7F) {
      if (serialLineLength_ > 0 && !serialOverflow_) {
        --serialLineLength_;
      }
      continue;
    }
    if (static_cast<unsigned char>(c) < 0x20) continue;
    if (serialOverflow_) continue;
    if (serialLineLength_ >= kMaxSerialLine) {
      serialOverflow_ = true;
      continue;
    }
    serialLine_[serialLineLength_++] = c;
  }
}

}  // namespace rpb_app
