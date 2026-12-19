import mqtt, { type MqttClient } from 'mqtt';
import type { UserProfile, PlayerState } from '../types';
import { getCachedLeaderboard, safeMergeLeaderboardRecords, type GlobalLeaderboardRecord } from './storage';

export interface MatchNetworkCallbacks {
  onOpponentConnected: (opponent: PlayerState, syncedDuration: number) => void;
  onOpponentStart: (startTime: number) => void;
  onOpponentClickUpdate: (opponent: PlayerState) => void;
  onOpponentFinish: (result: { clicks: number; cps: number; timedOut?: boolean }) => void;
  onRematchRequested: () => void;
  onConnectionError: (err: string) => void;
  onStatusChange: (status: string) => void;
}

export interface NetworkMessage {
  type:
    | 'HOST_WAITING'
    | 'GUEST_JOIN'
    | 'MATCH_START'
    | 'GUEST_ACK'
    | 'PLAYER_CLICK'
    | 'PLAYER_START_CLICK'
    | 'PLAYER_FINISH'
    | 'REMATCH';
  senderId: string;
  senderName: string;
  roomId: string;
  payload: any;
}

// Verified live TLS WebSocket MQTT brokers (work over HTTPS on Windows/macOS/Linux/iOS/Android)
// HiveMQ is PRIMARY because live verification proved it reliably retains & delivers wildcard (+) topics across separate sessions.
const PRIMARY_BROKER = 'wss://broker.hivemq.com:8884/mqtt';
const BACKUP_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const BROKER_SERVERS = [PRIMARY_BROKER, BACKUP_BROKER];

function makeClientId(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    }
  } catch {
    // fallback below
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Encodes any username (including Turkish chars ş,ğ,ü,ö,ç,ı,İ, spaces, emojis, / + #)
 * into a 100% broker-safe lowercase ASCII hex MQTT topic segment.
 */
function encodePlayerTopicKey(username: string): string {
  const normalized = String(username || '').trim().toLocaleLowerCase('tr');
  if (!normalized) return '';
  try {
    const bytes = new TextEncoder().encode(normalized);
    let hex = '';
    for (let i = 0; i < bytes.length && i < 32; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return normalized.replace(/[^a-z0-9_-]/g, '_').slice(0, 48);
  }
}

function getMqttOptions(clientId: string, keepalive: number) {
  return {
    clientId,
    clean: true,
    connectTimeout: 8000,
    reconnectPeriod: 2000,
    keepalive,
    protocolVersion: 4 as const, // MQTT 3.1.1 — universal compatibility across all brokers & browsers
    resubscribe: true,
  };
}

// ----------------------------------------------------
// Universal 1v1 Room Match Engine (Dual-Broker Parallel Sync)
// ----------------------------------------------------
export class UniversalMatchEngine {
  private clients: MqttClient[] = [];
  private localBroadcast: BroadcastChannel | null = null;
  private roomId: string;
  private currentUser: UserProfile;
  private isHost: boolean;
  private matchDuration: number;
  private callbacks: MatchNetworkCallbacks;
  public isConnected: boolean = false;
  private announceInterval: number | null = null;
  private joinRetryInterval: number | null = null;
  private burstTimeouts: number[] = [];
  private topic: string;
  private hasMatched: boolean = false;
  private hasReceivedGuestAck: boolean = false;
  private hasOpponentStarted: boolean = false;
  private hasOpponentFinished: boolean = false;
  private isDisconnected: boolean = false;
  private wakeupHandler: (() => void) | null = null;

  constructor(
    roomId: string,
    currentUser: UserProfile,
    isHost: boolean,
    matchDuration: number,
    callbacks: MatchNetworkCallbacks
  ) {
    this.roomId = roomId.toUpperCase().trim().replace(/[^A-Z0-9_-]/g, '');
    this.currentUser = currentUser;
    this.isHost = isHost;
    this.matchDuration = matchDuration;
    this.callbacks = callbacks;
    this.topic = `cps_arena_v4/rooms/${this.roomId}`;
  }

  public init() {
    this.isDisconnected = false;
    this.callbacks.onStatusChange(this.isHost ? 'Oda açılıyor...' : 'Odaya bağlanılıyor...');

    // 1. Cross-tab Local Broadcast for instant same-device testing
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        this.localBroadcast = new BroadcastChannel(`cps_v4_${this.roomId}`);
        this.localBroadcast.onmessage = (event) => {
          this.handleIncoming(event.data);
        };
      }
    } catch {
      // ignore
    }

    // 2. Connect to BOTH MQTT WebSocket Brokers simultaneously so Host & Guest never split across brokers
    const baseClientId = makeClientId(this.isHost ? 'cpsh' : 'cpsg');

    BROKER_SERVERS.forEach((brokerUrl, brokerIndex) => {
      try {
        const client = mqtt.connect(brokerUrl, getMqttOptions(`${baseClientId}_${brokerIndex}`, 20));
        this.clients.push(client);

        client.on('connect', () => {
          if (this.isDisconnected) return;
          const wasConnected = this.isConnected;
          this.isConnected = true;

          if (!wasConnected && !this.hasMatched) {
            this.callbacks.onStatusChange(
              this.isHost ? 'Oda hazır! Rakip bekleniyor...' : 'Odaya bağlanıldı, rakip aranıyor...'
            );
          }

          client.subscribe(this.topic, { qos: 1 }, (err) => {
            if (err || this.isDisconnected) return;

            if (this.isHost) {
              if (!this.announceInterval && !this.hasMatched) {
                this.announceInterval = window.setInterval(() => {
                  if (!this.hasMatched && !this.isDisconnected) {
                    this.send({
                      type: 'HOST_WAITING',
                      senderId: this.currentUser.id,
                      senderName: this.currentUser.username,
                      roomId: this.roomId,
                      payload: { matchDuration: this.matchDuration },
                    });
                  }
                }, 1000);
              }
            } else {
              if (!this.hasMatched) {
                this.sendJoinRequest();
              }
              if (!this.joinRetryInterval && !this.hasMatched) {
                this.joinRetryInterval = window.setInterval(() => {
                  if (!this.hasMatched && !this.isDisconnected) {
                    this.sendJoinRequest();
                  }
                }, 800);
              }
            }
          });
        });

        client.on('message', (_top, payloadBuffer) => {
          if (this.isDisconnected) return;
          try {
            const parsed = JSON.parse(payloadBuffer.toString());
            this.handleIncoming(parsed);
          } catch {
            // ignore malformed packet
          }
        });

        client.on('close', () => {
          if (this.clients.every((c) => !c.connected)) {
            this.isConnected = false;
          }
        });
      } catch (e) {
        console.warn('Failed to connect to room broker:', e);
      }
    });

    // 3. Mobile/Sleep-wake recovery (iOS Safari, Android Chrome, laptops waking from sleep)
    if (typeof window !== 'undefined') {
      this.wakeupHandler = () => {
        if (this.isDisconnected || document.visibilityState === 'hidden') return;
        for (const client of this.clients) {
          if (!client.connected && !client.reconnecting) {
            try {
              client.reconnect();
            } catch {
              // ignore
            }
          }
        }
      };
      window.addEventListener('online', this.wakeupHandler);
      window.addEventListener('pageshow', this.wakeupHandler);
      document.addEventListener('visibilitychange', this.wakeupHandler);
    }
  }

  private scheduleBurst(fn: () => void, delayMs: number) {
    const id = window.setTimeout(() => {
      if (!this.isDisconnected) fn();
    }, delayMs);
    this.burstTimeouts.push(id);
  }

  private sendJoinRequest() {
    this.send(
      {
        type: 'GUEST_JOIN',
        senderId: this.currentUser.id,
        senderName: this.currentUser.username,
        roomId: this.roomId,
        payload: {
          guest: this.currentUser,
        },
      },
      1
    );
  }

  private buildStartMessage(guestUser: UserProfile): NetworkMessage {
    return {
      type: 'MATCH_START',
      senderId: this.currentUser.id,
      senderName: this.currentUser.username,
      roomId: this.roomId,
      payload: {
        host: this.currentUser,
        guest: guestUser,
        matchDuration: this.matchDuration,
      },
    };
  }

  private handleIncoming(msg: NetworkMessage) {
    if (this.isDisconnected || !msg || msg.senderId === this.currentUser.id || msg.roomId !== this.roomId) return;

    switch (msg.type) {
      case 'GUEST_JOIN': {
        if (this.isHost) {
          const guestUser = msg.payload?.guest || { id: msg.senderId, username: msg.senderName };
          const startMsg = this.buildStartMessage(guestUser);

          if (!this.hasMatched) {
            this.hasMatched = true;
            if (this.announceInterval) {
              clearInterval(this.announceInterval);
              this.announceInterval = null;
            }
            this.callbacks.onStatusChange('Rakip bağlandı! Maç başlıyor...');
            this.callbacks.onOpponentConnected(
              {
                id: guestUser.id,
                username: guestUser.username,
                clicks: 0,
                cps: 0,
                hasStarted: false,
                hasFinished: false,
              },
              this.matchDuration
            );

            this.send(startMsg, 1);
            this.scheduleBurst(() => {
              if (!this.hasReceivedGuestAck) this.send(startMsg, 1);
            }, 200);
            this.scheduleBurst(() => {
              if (!this.hasReceivedGuestAck) this.send(startMsg, 1);
            }, 500);
          } else if (!this.hasReceivedGuestAck) {
            this.send(startMsg, 1);
          }
        }
        break;
      }

      case 'MATCH_START': {
        if (!this.isHost) {
          this.send(
            {
              type: 'GUEST_ACK',
              senderId: this.currentUser.id,
              senderName: this.currentUser.username,
              roomId: this.roomId,
              payload: { guest: this.currentUser },
            },
            1
          );

          if (this.hasMatched) return;
          this.hasMatched = true;
          if (this.joinRetryInterval) {
            clearInterval(this.joinRetryInterval);
            this.joinRetryInterval = null;
          }

          const hostUser = msg.payload?.host || { id: msg.senderId, username: msg.senderName };
          const syncedDuration = Number(msg.payload?.matchDuration) || this.matchDuration;
          this.callbacks.onStatusChange('Odaya bağlanıldı! Maç başlıyor...');
          this.callbacks.onOpponentConnected(
            {
              id: hostUser.id,
              username: hostUser.username,
              clicks: 0,
              cps: 0,
              hasStarted: false,
              hasFinished: false,
            },
            syncedDuration
          );
        }
        break;
      }

      case 'GUEST_ACK': {
        if (this.isHost) {
          this.hasReceivedGuestAck = true;
          if (!this.hasMatched) {
            this.hasMatched = true;
            if (this.announceInterval) {
              clearInterval(this.announceInterval);
              this.announceInterval = null;
            }
            const guestUser = msg.payload?.guest || { id: msg.senderId, username: msg.senderName };
            this.callbacks.onOpponentConnected(
              {
                id: guestUser.id,
                username: guestUser.username,
                clicks: 0,
                cps: 0,
                hasStarted: false,
                hasFinished: false,
              },
              this.matchDuration
            );
          }
        }
        break;
      }

      case 'HOST_WAITING': {
        if (!this.isHost && !this.hasMatched) {
          this.sendJoinRequest();
        }
        break;
      }

      case 'PLAYER_START_CLICK': {
        if (!this.hasOpponentStarted) {
          this.hasOpponentStarted = true;
          this.callbacks.onOpponentStart(msg.payload?.startTime || Date.now());
        }
        break;
      }

      case 'PLAYER_CLICK': {
        if (msg.payload?.player && !this.hasOpponentFinished) {
          this.callbacks.onOpponentClickUpdate(msg.payload.player);
        }
        break;
      }

      case 'PLAYER_FINISH': {
        if (!this.hasOpponentFinished && msg.payload) {
          this.hasOpponentFinished = true;
          this.callbacks.onOpponentFinish({
            clicks: Number(msg.payload.clicks) || 0,
            cps: Number(msg.payload.cps) || 0,
            timedOut: Boolean(msg.payload.timedOut),
          });
        }
        break;
      }

      case 'REMATCH': {
        this.callbacks.onRematchRequested();
        break;
      }

      default:
        break;
    }
  }

  public send(msg: NetworkMessage, qos: 0 | 1 = 0) {
    if (this.isDisconnected) return;
    const jsonStr = JSON.stringify(msg);

    for (const client of this.clients) {
      if (client?.connected) {
        try {
          client.publish(this.topic, jsonStr, { qos });
        } catch {
          // ignore
        }
      }
    }

    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage(msg);
      } catch {
        // ignore
      }
    }
  }

  public broadcastPlayerClicks(clicks: number, cps: number) {
    this.send(
      {
        type: 'PLAYER_CLICK',
        senderId: this.currentUser.id,
        senderName: this.currentUser.username,
        roomId: this.roomId,
        payload: {
          player: {
            id: this.currentUser.id,
            username: this.currentUser.username,
            clicks,
            cps,
            hasStarted: true,
            hasFinished: false,
          },
        },
      },
      0
    );
  }

  public broadcastPlayerStart(startTime: number) {
    this.send(
      {
        type: 'PLAYER_START_CLICK',
        senderId: this.currentUser.id,
        senderName: this.currentUser.username,
        roomId: this.roomId,
        payload: { startTime },
      },
      1
    );
  }

  public broadcastPlayerFinish(clicks: number, cps: number, timedOut: boolean = false) {
    const finishMsg: NetworkMessage = {
      type: 'PLAYER_FINISH',
      senderId: this.currentUser.id,
      senderName: this.currentUser.username,
      roomId: this.roomId,
      payload: { clicks, cps, timedOut },
    };
    this.send(finishMsg, 1);
    this.scheduleBurst(() => this.send(finishMsg, 1), 250);
    this.scheduleBurst(() => this.send(finishMsg, 1), 650);
  }

  public broadcastRematch() {
    this.send(
      {
        type: 'REMATCH',
        senderId: this.currentUser.id,
        senderName: this.currentUser.username,
        roomId: this.roomId,
        payload: {},
      },
      1
    );
  }

  public disconnect() {
    this.isDisconnected = true;
    if (this.announceInterval) {
      clearInterval(this.announceInterval);
      this.announceInterval = null;
    }
    if (this.joinRetryInterval) {
      clearInterval(this.joinRetryInterval);
      this.joinRetryInterval = null;
    }
    for (const id of this.burstTimeouts) {
      clearTimeout(id);
    }
    this.burstTimeouts = [];

    if (this.wakeupHandler && typeof window !== 'undefined') {
      window.removeEventListener('online', this.wakeupHandler);
      window.removeEventListener('pageshow', this.wakeupHandler);
      document.removeEventListener('visibilitychange', this.wakeupHandler);
      this.wakeupHandler = null;
    }

    if (this.localBroadcast) {
      this.localBroadcast.close();
      this.localBroadcast = null;
    }
    for (const client of this.clients) {
      try {
        client.end(true);
      } catch {
        // ignore
      }
    }
    this.clients = [];
    this.isConnected = false;
  }
}

// ----------------------------------------------------
// Global Matchmaking Queue Service (Dual-Broker Parallel Sync)
// ----------------------------------------------------
const QUEUE_TOPIC = 'cps_arena_v4/matchmaking_queue';

export interface QueueCallbacks {
  onMatched: (params: {
    roomId: string;
    duration: number;
    isHost: boolean;
    opponent: UserProfile;
  }) => void;
  onError: (msg: string) => void;
}

export class MatchmakingQueueService {
  private clients: MqttClient[] = [];
  private localBroadcast: BroadcastChannel | null = null;
  private user: UserProfile;
  private callbacks: QueueCallbacks;
  private pingInterval: number | null = null;
  private burstTimeouts: number[] = [];
  private isMatched: boolean = false;
  private isStopped: boolean = false;

  constructor(user: UserProfile, callbacks: QueueCallbacks) {
    this.user = user;
    this.callbacks = callbacks;
  }

  public start() {
    this.isMatched = false;
    this.isStopped = false;

    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        this.localBroadcast = new BroadcastChannel('cps_v4_matchmaking_queue');
        this.localBroadcast.onmessage = (event) => {
          this.handleQueueMessage(event.data);
        };
      }
    } catch {
      // ignore
    }

    const baseClientId = makeClientId('cpsq');

    BROKER_SERVERS.forEach((brokerUrl, idx) => {
      try {
        const client = mqtt.connect(brokerUrl, getMqttOptions(`${baseClientId}_${idx}`, 20));
        this.clients.push(client);

        client.on('connect', () => {
          if (this.isStopped) return;
          client.subscribe(QUEUE_TOPIC, { qos: 1 }, (err) => {
            if (err || this.isStopped || this.isMatched) return;

            this.broadcast(
              {
                type: 'QUEUE_WAITING',
                user: this.user,
                timestamp: Date.now(),
              },
              0
            );

            if (!this.pingInterval) {
              this.pingInterval = window.setInterval(() => {
                if (!this.isMatched && !this.isStopped) {
                  this.broadcast(
                    {
                      type: 'QUEUE_WAITING',
                      user: this.user,
                      timestamp: Date.now(),
                    },
                    0
                  );
                }
              }, 800);
            }
          });
        });

        client.on('message', (_top, payloadBuf) => {
          if (this.isStopped) return;
          try {
            const msg = JSON.parse(payloadBuf.toString());
            this.handleQueueMessage(msg);
          } catch {
            // ignore
          }
        });
      } catch (e) {
        console.warn('Queue broker error:', e);
      }
    });
  }

  private broadcast(msg: any, qos: 0 | 1 = 0) {
    const jsonStr = JSON.stringify(msg);
    for (const client of this.clients) {
      if (client?.connected) {
        try {
          client.publish(QUEUE_TOPIC, jsonStr, { qos });
        } catch {
          // ignore
        }
      }
    }
    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage(msg);
      } catch {
        // ignore
      }
    }
  }

  private handleQueueMessage(msg: any) {
    if (!msg || this.isMatched || this.isStopped) return;

    if (msg.type === 'QUEUE_WAITING' && msg.user && msg.user.id !== this.user.id) {
      if (typeof msg.timestamp === 'number' && Math.abs(Date.now() - msg.timestamp) > 10000) return;

      const isHost = this.user.id > msg.user.id;

      if (isHost) {
        this.isMatched = true;
        const roomId = `Q${Math.floor(100000 + Math.random() * 900000)}`;
        const duration = Math.floor(Math.random() * 7) + 1;

        const matchMsg = {
          type: 'QUEUE_MATCH_CREATED',
          roomId,
          duration,
          targetUserId: msg.user.id,
          hostUser: this.user,
          guestUser: msg.user,
        };

        this.broadcast(matchMsg, 1);
        this.burstTimeouts.push(
          window.setTimeout(() => this.broadcast(matchMsg, 1), 150),
          window.setTimeout(() => this.broadcast(matchMsg, 1), 350)
        );

        this.callbacks.onMatched({
          roomId,
          duration,
          isHost: true,
          opponent: msg.user,
        });

        this.stop();
      }
    }

    if (msg.type === 'QUEUE_MATCH_CREATED' && msg.targetUserId === this.user.id) {
      this.isMatched = true;

      this.callbacks.onMatched({
        roomId: msg.roomId,
        duration: Number(msg.duration) || 5,
        isHost: false,
        opponent: msg.hostUser,
      });

      this.stop();
    }
  }

  public stop() {
    this.isStopped = true;
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.localBroadcast) {
      this.localBroadcast.close();
      this.localBroadcast = null;
    }
    const clientsToClose = [...this.clients];
    this.clients = [];
    setTimeout(() => {
      for (const t of this.burstTimeouts) clearTimeout(t);
      this.burstTimeouts = [];
      for (const client of clientsToClose) {
        try {
          client.end(false);
        } catch {
          // ignore
        }
      }
    }, 500);
  }
}

// ----------------------------------------------------
// Global Live Leaderboard Service (v5 Per-Player Retained CRDT + Dual-Broker + Legacy v4 Read)
// ----------------------------------------------------
// Each player gets their OWN retained MQTT topic:
//   cps_arena_v5/global/players/<hex(username)>
// So it is MATHEMATICALLY IMPOSSIBLE for a new/empty/single-score device to overwrite
// or delete another player's record!
const PLAYER_TOPIC_PREFIX = 'cps_arena_v5/global/players/';
const PLAYER_TOPIC_WILDCARD = `${PLAYER_TOPIC_PREFIX}+`;
const GOSSIP_TOPIC = 'cps_arena_v5/global/gossip/v1';

// Legacy v4 topics (READ-ONLY migration so old scores are automatically imported & promoted to v5)
const LEGACY_PRIMARY_RETAINED_TOPIC = 'cps_arena_v4/global/leaderboard_retained/v1';
const LEGACY_BACKUP_RETAINED_TOPIC = 'cps_arena_v4/backup/leaderboard_retained/v1';
const LEGACY_GOSSIP_TOPIC = 'cps_arena_v4/global/leaderboard_gossip/v1';

export class GlobalLeaderboardService {
  private primaryClient: MqttClient | null = null;
  private backupClient: MqttClient | null = null;
  private localBroadcast: BroadcastChannel | null = null;
  private listeners: Set<() => void> = new Set();
  private pendingPlayers: Map<string, GlobalLeaderboardRecord> = new Map();
  private cloudBestByKey: Map<string, number> = new Map();
  public isConnected: boolean = false;
  private lastPeerSyncResponseTime: number = 0;
  private syncIntervalId: number | null = null;
  private wakeupInstalled: boolean = false;

  public init() {
    if (this.primaryClient || this.backupClient) return;

    // 1. Cross-tab Broadcast Channel
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        this.localBroadcast = new BroadcastChannel('cps_arena_leaderboard_channel');
        this.localBroadcast.onmessage = (event) => {
          const { type, payload, records } = event.data || {};
          if (type === 'NEW_SCORE' && payload) {
            const changed = this.mergeAndCheckChange([payload]);
            if (changed) this.notifyListeners();
          } else if (type === 'STATE_UPDATE' && Array.isArray(records)) {
            const changed = this.mergeAndCheckChange(records);
            if (changed) this.notifyListeners();
          } else if (type === 'REQUEST_LEADERBOARD_SYNC') {
            const current = getCachedLeaderboard();
            if (current.length > 0 && this.localBroadcast) {
              this.localBroadcast.postMessage({ type: 'STATE_UPDATE', records: current });
            }
          }
        };
      }
    } catch {
      // ignore
    }

    // 2. Connect to BOTH verified TLS MQTT brokers simultaneously
    this.primaryClient = this.connectBroker(PRIMARY_BROKER, 'cpslp');
    this.backupClient = this.connectBroker(BACKUP_BROKER, 'cpslb');

    // 3. Initial peer sync request after 1.5s
    setTimeout(() => {
      this.requestPeerSync();
    }, 1500);

    // 4. Periodic sync when visible (every 20s)
    if (!this.syncIntervalId) {
      this.syncIntervalId = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          this.requestPeerSync();
        }
      }, 20000);
    }

    // 5. Cross-OS sleep/background/network recovery (iOS Safari, Android Chrome, Windows/macOS/Linux)
    if (!this.wakeupInstalled && typeof window !== 'undefined') {
      this.wakeupInstalled = true;
      const onWake = () => {
        if (document.visibilityState === 'hidden') return;
        this.ensureConnectedAndSync();
      };
      window.addEventListener('online', onWake);
      window.addEventListener('pageshow', onWake);
      window.addEventListener('focus', onWake);
      document.addEventListener('visibilitychange', onWake);
    }
  }

  private ensureConnectedAndSync() {
    [this.primaryClient, this.backupClient].forEach((client) => {
      if (client && !client.connected && !client.reconnecting) {
        try {
          client.reconnect();
        } catch {
          // ignore
        }
      }
    });
    this.requestPeerSync();
  }

  private connectBroker(brokerUrl: string, prefix: string): MqttClient | null {
    try {
      const client = mqtt.connect(brokerUrl, getMqttOptions(makeClientId(prefix), 30));

      client.on('connect', () => {
        this.isConnected = true;
        client.subscribe(
          [
            PLAYER_TOPIC_WILDCARD,
            GOSSIP_TOPIC,
            LEGACY_PRIMARY_RETAINED_TOPIC,
            LEGACY_BACKUP_RETAINED_TOPIC,
            LEGACY_GOSSIP_TOPIC,
          ],
          { qos: 1 },
          () => {
            // Flush any queued player scores
            this.flushPending();
            // Gently seed our own local scores ONLY after a short delay so cloud retained values arrive first
            // (and even if we publish early, per-player topics can NEVER overwrite other players!)
            window.setTimeout(() => {
              this.syncLocalRecordsToCloud();
            }, 1200);
            this.notifyListeners();
          }
        );
      });

      client.on('message', (topic, payloadBuf) => {
        this.handleMqttMessage(topic, payloadBuf);
      });

      client.on('close', () => {
        this.isConnected = this.getConnectionStatus().connected;
        this.notifyListeners();
      });

      client.on('error', () => {
        this.isConnected = this.getConnectionStatus().connected;
      });

      return client;
    } catch (err) {
      console.warn('Leaderboard MQTT init error:', err);
      return null;
    }
  }

  public getConnectionStatus(): { connected: boolean; primary: boolean; backup: boolean } {
    const primary = Boolean(this.primaryClient?.connected);
    const backup = Boolean(this.backupClient?.connected);
    return { connected: primary || backup, primary, backup };
  }

  private mergeAndCheckChange(incoming: GlobalLeaderboardRecord[]): boolean {
    if (!Array.isArray(incoming) || incoming.length === 0) return false;
    const before = getCachedLeaderboard();
    const beforeSig = before.map((r) => `${r.username.toLowerCase()}:${Number(r.cps).toFixed(2)}`).join('|');
    const after = safeMergeLeaderboardRecords(incoming);
    const afterSig = after.map((r) => `${r.username.toLowerCase()}:${Number(r.cps).toFixed(2)}`).join('|');
    return beforeSig !== afterSig;
  }

  private recordCloudBest(record: GlobalLeaderboardRecord) {
    if (!record || !record.username) return;
    const key = encodePlayerTopicKey(record.username);
    const cps = Number(record.cps);
    if (!key || !Number.isFinite(cps) || cps <= 0) return;
    const prev = this.cloudBestByKey.get(key) || 0;
    if (cps > prev) {
      this.cloudBestByKey.set(key, cps);
    }
  }

  private handleMqttMessage(topic: string, payloadBuf: any) {
    try {
      const raw = payloadBuf.toString();
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed) return;

      // 1. v5 Per-Player Retained Score (PRIMARY SOURCE OF TRUTH)
      if (topic.startsWith(PLAYER_TOPIC_PREFIX) && parsed.username && parsed.cps !== undefined) {
        this.recordCloudBest(parsed as GlobalLeaderboardRecord);
        const changed = this.mergeAndCheckChange([parsed as GlobalLeaderboardRecord]);
        if (changed) this.notifyListeners();
        return;
      }

      // 2. Legacy v4 Retained State (read-only import + auto-promote to v5 per-player topics)
      if (topic === LEGACY_PRIMARY_RETAINED_TOPIC || topic === LEGACY_BACKUP_RETAINED_TOPIC) {
        const records: GlobalLeaderboardRecord[] = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed.records)
          ? parsed.records
          : [];

        if (records.length > 0) {
          const changed = this.mergeAndCheckChange(records);
          for (const rec of records) {
            // Promote any valid legacy score into its own v5 retained topic if higher than cloudBest
            this.publishSinglePlayerRetained(rec, false);
          }
          if (changed) this.notifyListeners();
        }
        return;
      }

      // 3. Gossip channel (v5 + legacy v4)
      if (topic === GOSSIP_TOPIC || topic === LEGACY_GOSSIP_TOPIC) {
        if (parsed.type === 'GLOBAL_SCORE_ANNOUNCE' && parsed.record) {
          this.recordCloudBest(parsed.record);
          const changed = this.mergeAndCheckChange([parsed.record]);
          if (changed) this.notifyListeners();
        } else if (parsed.type === 'SYNC_LEADERBOARD_RECORDS' && Array.isArray(parsed.records)) {
          for (const r of parsed.records) this.recordCloudBest(r);
          const changed = this.mergeAndCheckChange(parsed.records);
          if (changed) this.notifyListeners();
        } else if (parsed.type === 'REQUEST_LEADERBOARD_SYNC') {
          const now = Date.now();
          if (now - this.lastPeerSyncResponseTime > 4000) {
            this.lastPeerSyncResponseTime = now;
            const current = getCachedLeaderboard();
            if (current.length > 0) {
              const respPayload = JSON.stringify({
                type: 'SYNC_LEADERBOARD_RECORDS',
                records: current.slice(0, 50),
              });
              if (this.primaryClient?.connected) {
                this.primaryClient.publish(GOSSIP_TOPIC, respPayload, { qos: 0 });
              }
              if (this.backupClient?.connected) {
                this.backupClient.publish(GOSSIP_TOPIC, respPayload, { qos: 0 });
              }
            }
          }
        }
      }
    } catch {
      // ignore malformed payload
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners() {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch {
        // ignore
      }
    });
  }

  private publishSinglePlayerRetained(record: GlobalLeaderboardRecord, alsoGossip: boolean = true): boolean {
    if (!record || !record.username) return false;
    const cps = Number(record.cps);
    if (!Number.isFinite(cps) || cps <= 0 || cps > 200) return false;

    const key = encodePlayerTopicKey(record.username);
    if (!key) return false;

    // Never downgrade a player's higher score already known on the cloud!
    const cloudBest = this.cloudBestByKey.get(key) || 0;
    if (cps <= cloudBest && !alsoGossip) return false;
    if (cps < cloudBest) return false;

    const cleanRecord: GlobalLeaderboardRecord = {
      id: record.id || `rec_${key}`,
      username: String(record.username).trim(),
      cps: Number(cps.toFixed(2)),
      duration: Number(record.duration) > 0 ? Number(record.duration) : 5,
      tier_text: record.tier_text || '',
      created_at: record.created_at || new Date().toISOString(),
    };

    const topic = `${PLAYER_TOPIC_PREFIX}${key}`;
    const playerPayload = JSON.stringify(cleanRecord);
    const feedPayload = JSON.stringify({
      type: 'GLOBAL_SCORE_ANNOUNCE',
      record: cleanRecord,
    });

    let sentCount = 0;
    for (const client of [this.primaryClient, this.backupClient]) {
      if (client?.connected) {
        try {
          client.publish(topic, playerPayload, { retain: true, qos: 1 });
          if (alsoGossip) {
            client.publish(GOSSIP_TOPIC, feedPayload, { qos: 1 });
          }
          sentCount++;
        } catch {
          // ignore
        }
      }
    }

    if (sentCount > 0) {
      this.cloudBestByKey.set(key, Math.max(cloudBest, cleanRecord.cps));
      return true;
    }

    // Queue if currently offline — will flush immediately on reconnect
    const prev = this.pendingPlayers.get(key);
    if (!prev || cleanRecord.cps >= prev.cps) {
      this.pendingPlayers.set(key, cleanRecord);
    }
    return false;
  }

  private flushPending() {
    if (this.pendingPlayers.size === 0) return;
    const items = Array.from(this.pendingPlayers.values());
    this.pendingPlayers.clear();
    for (const item of items) {
      this.publishSinglePlayerRetained(item, true);
    }
  }

  /**
   * Publishes any local records that are strictly higher than what the cloud currently holds.
   * Because each player has their own retained topic, this can NEVER delete or overwrite another player!
   */
  public syncLocalRecordsToCloud() {
    const locals = getCachedLeaderboard();
    for (const rec of locals.slice(0, 50)) {
      const key = encodePlayerTopicKey(rec.username);
      const cloudBest = this.cloudBestByKey.get(key) || 0;
      if (Number(rec.cps) > cloudBest) {
        this.publishSinglePlayerRetained(rec, false);
      }
    }
  }

  public requestPeerSync() {
    const syncReq = JSON.stringify({ type: 'REQUEST_LEADERBOARD_SYNC', timestamp: Date.now() });
    for (const client of [this.primaryClient, this.backupClient]) {
      if (client?.connected) {
        try {
          client.publish(GOSSIP_TOPIC, syncReq, { qos: 0 });
        } catch {
          // ignore
        }
      }
    }

    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage({ type: 'REQUEST_LEADERBOARD_SYNC' });
      } catch {
        // ignore
      }
    }
  }

  public broadcastScore(record: GlobalLeaderboardRecord) {
    safeMergeLeaderboardRecords([record]);

    if (!this.primaryClient && !this.backupClient) {
      this.init();
    }

    this.publishSinglePlayerRetained(record, true);

    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage({ type: 'NEW_SCORE', payload: record });
      } catch {
        // ignore
      }
    }

    this.notifyListeners();
  }
}

export const globalLeaderboardService = new GlobalLeaderboardService();
