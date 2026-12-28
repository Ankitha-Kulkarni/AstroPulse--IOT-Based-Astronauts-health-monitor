#include <Wire.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Preferences.h>
#include "MAX30105.h"
#include "heartRate.h"

// Declared up here because the Arduino build adds function prototypes above the code.
struct Reading { int bpm; int spo2; };

// No passwords or keys in this file: set them from <your-site>/setup.html over USB.
const char* SERVER_PATH = "/api/ingest";
String wifiSsid, wifiPass, serverHost, deviceKey;
Preferences prefs;

#define LED_BRIGHTNESS   20
#define SWAP_RED_IR      1
#define FINGER_THRESHOLD 10000
#define SEND_INTERVAL    2000
#define DC_ALPHA         0.002f
#define HP_ALPHA         0.03f
#define LP_ALPHA         0.20f
#define SPO2_OFFSET      0.0
#define WARMUP_SAMPLES   100
#define BLOCK_SAMPLES    100

MAX30105 sensor;
#define RATE_SIZE 5
float rates[RATE_SIZE];
int rateSpot = 0, rateCount = 0;
unsigned long lastBeat = 0;
bool fingerOn = false, dcInit = false;
float dcIR = 0, dcRed = 0, fastIR = 0, fastRed = 0, lpIR = 0, lpRed = 0;
int warmup = 0;
double sumSqIR = 0, sumSqRed = 0, sumDcIR = 0, sumDcRed = 0;
int blockN = 0;
#define SPO2_HIST 5
float spo2Hist[SPO2_HIST];
int spo2Pos = 0, spo2Count = 0;
uint32_t lastIR = 0;
unsigned long lastSent = 0, lastWiFiTry = 0, lastPrint = 0;

bool configured() { return wifiSsid.length() && serverHost.length() && deviceKey.length(); }

// ===================== SETTINGS OVER USB =====================
void loadConfig() {
  prefs.begin("astro", false);
  wifiSsid   = prefs.getString("ssid", "");
  wifiPass   = prefs.getString("pass", "");
  serverHost = prefs.getString("host", "");
  deviceKey  = prefs.getString("key", "");
}

void handleLine(String line) {
  if (line == "PING") { Serial.println("@ASTROPULSE"); return; }
  if (!line.startsWith("CFG\t")) return;
  String f[4];
  int start = 4;
  for (int i = 0; i < 4; i++) {
    int end = line.indexOf('\t', start);
    if ((i < 3) != (end >= 0)) return;          // wrong number of fields
    f[i] = end < 0 ? line.substring(start) : line.substring(start, end);
    start = end + 1;
  }
  prefs.putString("ssid", f[0]);
  prefs.putString("pass", f[1]);
  prefs.putString("host", f[2]);
  prefs.putString("key",  f[3]);
  Serial.println("@SAVED");
  Serial.flush();
  delay(300);
  ESP.restart();
}

void readSerialConfig() {
  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n') { handleLine(line); line = ""; }
    else if (c != '\r' && line.length() < 400) line += c;
  }
}

// ===================== WIFI =====================
void connectWiFi() {
  if (!configured() || WiFi.status() == WL_CONNECTED) return;
  Serial.println("Connecting to WiFi...");
  WiFi.disconnect();
  WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
}

bool waitForWiFi(unsigned long timeoutMs) {
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) {
    readSerialConfig();
    delay(100);
  }
  return WiFi.status() == WL_CONNECTED;
}

// ===================== SIGNAL PROCESSING =====================
void resetSignal() {
  dcInit = false;
  warmup = blockN = spo2Count = spo2Pos = rateCount = rateSpot = 0;
  sumSqIR = sumSqRed = sumDcIR = sumDcRed = 0;
  lastBeat = 0;
}

void processSample(uint32_t red, uint32_t ir) {
#if SWAP_RED_IR
  uint32_t t = red; red = ir; ir = t;
#endif
  lastIR = ir;
  if (ir < FINGER_THRESHOLD) {
    if (fingerOn) { fingerOn = false; resetSignal(); }
    return;
  }
  if (!fingerOn) { fingerOn = true; resetSignal(); }
  if (!dcInit) {
    dcIR = fastIR = ir;
    dcRed = fastRed = red;
    lpIR = lpRed = 0;
    dcInit = true;
  }

  if (checkForBeat((long)ir)) {
    unsigned long now = millis();
    if (lastBeat > 0) {
      float bpm = 60000.0f / (now - lastBeat);
      if (bpm > 40 && bpm < 180) {
        rates[rateSpot] = bpm;
        rateSpot = (rateSpot + 1) % RATE_SIZE;
        if (rateCount < RATE_SIZE) rateCount++;
      }
    }
    lastBeat = now;
  }

  dcIR  += ((float)ir  - dcIR)  * DC_ALPHA;
  dcRed += ((float)red - dcRed) * DC_ALPHA;
  fastIR  += ((float)ir  - fastIR)  * HP_ALPHA;
  fastRed += ((float)red - fastRed) * HP_ALPHA;
  lpIR  += (((float)ir  - fastIR)  - lpIR)  * LP_ALPHA;
  lpRed += (((float)red - fastRed) - lpRed) * LP_ALPHA;

  if (warmup < WARMUP_SAMPLES) { warmup++; return; }

  sumSqIR  += (double)lpIR  * lpIR;
  sumSqRed += (double)lpRed * lpRed;
  sumDcIR  += dcIR;
  sumDcRed += dcRed;

  if (++blockN >= BLOCK_SAMPLES) {
    double rmsIR   = sqrt(sumSqIR / blockN), rmsRed = sqrt(sumSqRed / blockN);
    double meanIR  = sumDcIR / blockN,       meanRed = sumDcRed / blockN;
    if (meanIR > 0 && meanRed > 0 && rmsIR > 0) {
      double R = (rmsRed / meanRed) / (rmsIR / meanIR);
      if (R > 0.2 && R < 1.5) {
        double spo2 = -45.060 * R * R + 30.354 * R + 94.845 + SPO2_OFFSET;
        if (spo2 > 100) spo2 = 100;
        spo2Hist[spo2Pos] = (float)spo2;
        spo2Pos = (spo2Pos + 1) % SPO2_HIST;
        if (spo2Count < SPO2_HIST) spo2Count++;
      }
    }
    sumSqIR = sumSqRed = sumDcIR = sumDcRed = 0;
    blockN = 0;
  }
}

float average(const float* v, int n) {
  if (n < 2) return 0;
  float sum = 0;
  for (int i = 0; i < n; i++) sum += v[i];
  return sum / n;
}

// ===================== UPLOADS (second core) =====================
QueueHandle_t uploadQueue;

void sendReading(const Reading& r) {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClientSecure client;
  client.setInsecure();   // prototype only: no certificate check
  HTTPClient http;
  http.setTimeout(15000);
  if (!http.begin(client, String("https://") + serverHost + SERVER_PATH)) return;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", deviceKey);
  int code = http.POST("{\"heartRate\":" + String(r.bpm) + ",\"spo2\":" + String(r.spo2) + "}");
  Serial.printf("@UPLOAD %d\n", code);
  http.end();
}

void uploadTask(void* param) {
  Reading r;
  for (;;) {
    if (xQueueReceive(uploadQueue, &r, portMAX_DELAY) == pdTRUE) sendReading(r);
  }
}

// ===================== SETUP / LOOP =====================
void setup() {
  Serial.setRxBufferSize(512);
  Serial.begin(115200);
  delay(500);
  loadConfig();
  Wire.begin(21, 22);

  if (!sensor.begin(Wire, I2C_SPEED_STANDARD)) {
    while (true) {
      static unsigned long t = 0;
      if (millis() - t > 3000) { t = millis(); Serial.println("MAX30102 not detected! Check wiring."); Serial.println("@NOSENSOR"); }
      readSerialConfig();
      delay(20);
    }
  }
  sensor.setup(LED_BRIGHTNESS, 4, 2, 400, 411, 4096);
  sensor.setPulseAmplitudeGreen(0);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  if (configured()) {
    connectWiFi();
    if (waitForWiFi(20000)) Serial.println("@WIFI_OK " + WiFi.localIP().toString());
    else Serial.println("@WIFI_FAIL");
  } else {
    Serial.println("Not set up yet: open <your-site>/setup.html");
  }

  resetSignal();
  uploadQueue = xQueueCreate(1, sizeof(Reading));
  xTaskCreatePinnedToCore(uploadTask, "upload", 8192, NULL, 1, NULL, 0);
}

void loop() {
  readSerialConfig();

  if (WiFi.status() != WL_CONNECTED && millis() - lastWiFiTry >= 10000) {
    lastWiFiTry = millis();
    connectWiFi();
  }

  sensor.check();
  while (sensor.available()) {
    uint32_t red = sensor.getFIFORed();
    uint32_t ir  = sensor.getFIFOIR();
    sensor.nextSample();
    processSample(red, ir);
  }

  if (millis() - lastPrint >= 1000) {
    lastPrint = millis();
    float bpm  = average(rates, rateCount);
    float spo2 = average(spo2Hist, spo2Count);

    if (!fingerOn) Serial.println("Place finger on sensor");
    else if (lastIR > 250000) Serial.println("Signal saturated - press lighter");
    else if (bpm == 0 || spo2 == 0) Serial.println("Measuring, keep still...");
    else {
      Serial.printf("Heart Rate: %.0f BPM   SpO2: %.0f %%\n", bpm, spo2);
      bool plausible = bpm >= 40 && bpm <= 180 && spo2 >= 80 && spo2 <= 100;
      if (plausible && configured() && millis() - lastSent >= SEND_INTERVAL) {
        Reading r = { (int)(bpm + 0.5f), (int)(spo2 + 0.5f) };
        if (xQueueSend(uploadQueue, &r, 0) == pdTRUE) lastSent = millis();
      }
    }
  }
}
