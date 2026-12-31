#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include <mqtt_client.h>

#include "app_config.h"
#include "rpb/journal.h"
#include "rpb/protocol.h"
#include "rpb/settings.h"
#include "servo_pwm.h"
#include "storage.h"

namespace rpb_app {

class App {
 public:
  void begin();
  void loop();

 private:
  enum class MessageKind : std::uint8_t {
    Action,
    Config,
  };

  struct QueuedMessage {
    MessageKind kind = MessageKind::Action;
    bool retained = false;
    bool duplicate = false;
    std::uint16_t length = 0;
    char data[rpb::kMaxPayloadBytes + 1] = {};
  };

  enum class OutboundKind : std::uint8_t {
    State,
    Config,
    Event,
  };

  struct QueuedOutbound {
    OutboundKind kind = OutboundKind::Event;
    bool retain = false;
    std::uint16_t length = 0;
    char payload[256] = {};
  };

  enum class MotionPhase : std::uint8_t {
    Idle,
    MoveToPress,
    HoldPress,
    MoveToRest,
    Cooldown,
  };

  enum class MotionPurpose : std::uint8_t {
    None,
    Tap,
    ForceOff,
    ConfigHome,
    PreviewPress,
    PreviewToPress,
    LocalRest,
  };

  // Initialization and top-level loops.
  void loadPersistedState();
  void initializeServo();
  void initializeNetwork();
  void setupWatchdog();
  void loopNetwork();
  void loopMotion();
  void loopSerial();
  void loopInbound();
  void loopStateAnnouncements();
  bool timeIsValid() const;
  std::int64_t nowEpochSeconds() const;
  bool isReadyNow() const;
  bool isIdleForNewWork() const;

  // MQTT transport.
  static void mqttEventHandler(void* handlerArguments, esp_event_base_t base,
                               std::int32_t eventId, void* eventData);
  void onMqttEvent(std::int32_t eventId, esp_mqtt_event_handle_t event);
  void enqueueMessage(MessageKind kind, bool retained, bool duplicate,
                      const char* data, std::size_t length);
  void resetFragment();
  bool queueOutbound(OutboundKind kind, const char* payload, bool retain);
  bool publishState(bool ready);
  bool publishConfig();
  void publishEvent(const char* id, const char* stage,
                    const char* reason = nullptr);
  static void mqttWorkerTaskThunk(void* argument);
  void mqttWorkerLoop();
  void recordSubscriptionAck(int msgId, bool granted);
  void consumeEarlySubscriptionAck();
  void resolveSubscriptionAttempt();

  // Command processing and persistence.
  void handleInbound(const QueuedMessage& message);
  void handleAction(const rpb::ActionCommand& command,
                    std::int64_t nowEpoch);
  void handleConfig(const rpb::ConfigCommand& command,
                    std::int64_t nowEpoch);
  void respondKnown(const rpb::JournalEntry& entry);
  bool beginJournalCommand(rpb::CommandKind kind, const char* id,
                           std::int64_t exp, std::int64_t nowEpoch);
  void recordRejected(rpb::CommandKind kind, const char* id,
                      std::int64_t exp, std::int64_t nowEpoch,
                      rpb::Reason reason);
  void markJournalDone(const char* id, std::int64_t nowEpoch);
  void markJournalRejected(const char* id, std::int64_t nowEpoch,
                           rpb::Reason reason);
  bool persistJournal();

  // Motion.
  void startMoveToPress(std::uint16_t restUs, std::uint16_t pressUs,
                        std::uint32_t holdMs, MotionPurpose purpose);
  void startMoveToRest(std::uint16_t fromUs, std::uint16_t toUs,
                       MotionPurpose purpose);
  void finishMotion(std::uint32_t nowMs);
  void finishActionAtRest(std::uint32_t nowMs);
  void finishPreviewOrLocalHome(MotionPurpose purpose);
  std::uint32_t nextRevision() const;

  // Local USB serial console.
  void printBanner();
  void printHelp();
  void printStatus();
  void printSettings();
  void processSerialLine(char* line);
  bool requireIdleForLocalCommand(const char* name);
  void discardDraft();
  void saveDraft();
  void previewRest();
  void previewPress(std::uint32_t holdMs);
  void resetJournalFromSerial();
  bool parseAngle(const char* text, int& deciDegrees);
  bool parseUnsigned(const char* text, std::uint32_t maxValue,
                     std::uint32_t& value);
  static void copyId(char* destination, const char* source);

  ServoPwm servo_;
  Storage storage_;
  rpb::Settings activeSettings_;
  rpb::Settings draftSettings_;
  bool draftDirty_ = false;
  rpb::Journal journal_;
  bool journalFault_ = false;

  std::uint32_t nextWifiAttemptMs_ = 0;
  bool sntpConfigured_ = false;
  bool mqttStarted_ = false;
  bool networkEnabled_ = false;
  bool watchdogAttached_ = false;

  QueueHandle_t inboundQueue_ = nullptr;
  QueueHandle_t outboundQueue_ = nullptr;
  TaskHandle_t mqttWorkerTask_ = nullptr;
  esp_mqtt_client_handle_t mqttClient_ = nullptr;
  std::string clientId_;
  std::string stateTopic_;
  std::string configTopic_;
  std::string eventTopic_;
  std::string commandTopic_;
  std::string configSetTopic_;
  volatile bool mqttConnected_ = false;
  volatile bool mqttSubscribed_ = false;
  volatile bool announcePending_ = false;
  volatile bool configAnnouncePending_ = false;
  volatile bool subscribeRequestInFlight_ = false;
  volatile bool commandSubscribeAcked_ = false;
  volatile bool configSubscribeAcked_ = false;
  volatile bool commandSubscribeGranted_ = false;
  volatile bool configSubscribeGranted_ = false;
  volatile int commandSubscribeMsgId_ = -1;
  volatile int configSubscribeMsgId_ = -1;
  volatile std::uint32_t subscribeDeadlineMs_ = 0;
  volatile std::uint32_t nextSubscribeAttemptMs_ = 0;
  volatile int earlySubscribeMsgId_ = -1;
  volatile bool earlySubscribeGranted_ = false;
  volatile bool earlySubscribeValid_ = false;
  bool hasPublishedState_ = false;
  bool lastPublishedReady_ = false;
  bool lastPublishedCalibrated_ = false;
  bool statePublishFailed_ = false;

  char fragment_[rpb::kMaxPayloadBytes + 1] = {};
  std::size_t fragmentLength_ = 0;
  std::size_t fragmentTotal_ = 0;
  MessageKind fragmentKind_ = MessageKind::Action;
  bool fragmentRetained_ = false;
  bool fragmentDuplicate_ = false;
  bool fragmentOverflow_ = false;

  MotionPhase phase_ = MotionPhase::Idle;
  MotionPurpose purpose_ = MotionPurpose::None;
  std::uint16_t motionRestUs_ = 0;
  std::uint16_t motionPressUs_ = 0;
  std::uint16_t segmentFromUs_ = 0;
  std::uint16_t segmentToUs_ = 0;
  std::uint32_t segmentStartedAtMs_ = 0;
  std::uint32_t segmentDurationMs_ = 0;
  std::uint32_t motionHoldMs_ = 0;
  std::uint32_t holdUntilMs_ = 0;
  std::uint32_t cooldownUntilMs_ = 0;
  char currentCommandId_[rpb::kMaxCommandIdLength + 1] = {};
  rpb::CommandKind currentCommandKind_ = rpb::CommandKind::Action;
  bool currentCommandActive_ = false;
  std::uint32_t lastMotionWriteMs_ = 0;

  char serialLine_[kMaxSerialLine + 1] = {};
  std::size_t serialLineLength_ = 0;
  bool serialOverflow_ = false;
  std::int64_t highestEpochSeen_ = 0;
};

}  // namespace rpb_app
