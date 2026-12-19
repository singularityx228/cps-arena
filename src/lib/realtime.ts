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

// Global public MQTT WebSocket brokers with SSL
const PRIMARY_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const BACKUP_BROKER = 'wss://broker.hivemq.com:8884/mqtt';
const BROKER_SERVERS = [PRIMARY_BROKER, BACKUP_BROKER];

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
    const baseClientId = `cps_${this.isHost ? 'h' : 'g'}_${this.currentUser.id.substring(0, 6)}_${Math.random().toString(36).substring(2, 6)}`;

    BROKER_SERVERS.forEach((brokerUrl, brokerIndex) => {
      try {
        const client = mqtt.connect(brokerUrl, {
          clientId: `${baseClientId}_${brokerIndex}`,
          clean: true,
          connectTimeout: 5000,
          reconnectPeriod: 2000,
          keepalive: 20,
        });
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
      // HOST receives GUEST_JOIN -> Host accepts once and sends MATCH_START with exact duration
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
            // Re-send MATCH_START if Guest retried before receiving it
            this.send(startMsg, 1);
          }
        }
        break;
      }

      // GUEST receives MATCH_START -> Guest accepts once, syncs duration and responds with GUEST_ACK
      case 'MATCH_START': {
        if (!this.isHost) {
          // Always ACK back so Host stops re-sending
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

      // HOST receives GUEST_ACK -> Stop bursts & confirm match if not already started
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

    // 1. Send via ALL connected MQTT WebSocket brokers
    for (const client of this.clients) {
      if (client?.connected) {
        try {
          client.publish(this.topic, jsonStr, { qos });
        } catch {
          // ignore
        }
      }
    }

    // 2. Send via Local BroadcastChannel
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

    // 1. Cross-tab Broadcast Channel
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

    // 2. Connect to BOTH MQTT WebSocket Brokers simultaneously
    const baseClientId = `q_${this.user.id.substring(0, 6)}_${Math.random().toString(36).substring(2, 6)}`;

    BROKER_SERVERS.forEach((brokerUrl, idx) => {
      try {
        const client = mqtt.connect(brokerUrl, {
          clientId: `${baseClientId}_${idx}`,
          clean: true,
          connectTimeout: 5000,
          reconnectPeriod: 2000,
          keepalive: 20,
        });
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

    // Ignore stale queue pings older than 5 seconds
    if (msg.type === 'QUEUE_WAITING' && msg.user && msg.user.id !== this.user.id) {
      if (typeof msg.timestamp === 'number' && Date.now() - msg.timestamp > 5000) return;

      // Deterministic Host Election: user with lexicographically larger ID acts as Host
      const isHost = this.user.id > msg.user.id;

      if (isHost) {
        this.isMatched = true;
        const roomId = `Q${Math.floor(100000 + Math.random() * 900000)}`;
        const duration = Math.floor(Math.random() * 7) + 1; // 1 - 7 seconds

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

    // If another player matched us (we are Guest)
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
    // Wait briefly so final QUEUE_MATCH_CREATED burst packets flush out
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
// Global Live Leaderboard Synchronization Service (ChronoPulse Dual-Broker Architecture)
// ----------------------------------------------------
const PRIMARY_RETAINED_TOPIC = 'cps_arena_v4/global/leaderboard_retained/v1';
const BACKUP_RETAINED_TOPIC = 'cps_arena_v4/backup/leaderboard_retained/v1';
const GOSSIP_TOPIC = 'cps_arena_v4/global/leaderboard_gossip/v1';

export class GlobalLeaderboardService {
  private primaryClient: MqttClient | null = null;
  private backupClient: MqttClient | null = null;
  private localBroadcast: BroadcastChannel | null = null;
  private listeners: Set<() => void> = new Set();
  private pendingBroadcasts: Map<string, GlobalLeaderboardRecord> = new Map();
  public isConnected: boolean = false;
  private maxSeenGlobalCount: number = 0;
  private lastPeerSyncResponseTime: number = 0;
  private syncIntervalId: number | null = null;

  public init() {
    if (this.primaryClient || this.backupClient) return; // already initialized

    this.maxSeenGlobalCount = getCachedLeaderboard().length;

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
            this.maxSeenGlobalCount = Math.max(this.maxSeenGlobalCount, records.length);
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

    // 2. Primary MQTT Broker (EMQX)
    this.initPrimaryMqtt();

    // 3. Backup MQTT Broker (HiveMQ Cloud Fallback)
    this.initBackupMqtt();

    // 4. Initial Peer Sync Request after 1.5s
    setTimeout(() => {
      this.requestPeerSync();
    }, 1500);

    // 5. Periodic Sync interval (every 20s)
    if (!this.syncIntervalId) {
      this.syncIntervalId = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          this.requestPeerSync();
        }
      }, 20000);
    }
  }

  public getConnectionStatus(): { connected: boolean; primary: boolean; backup: boolean } {
    const primary = Boolean(this.primaryClient?.connected);
    const backup = Boolean(this.backupClient?.connected);
    return { connected: primary || backup, primary, backup };
  }

  private mergeAndCheckChange(incoming: GlobalLeaderboardRecord[]): boolean {
    const before = getCachedLeaderboard();
    const beforeSig = before.map((r) => `${r.username.toLowerCase()}:${Number(r.cps).toFixed(2)}`).join('|');
    const after = safeMergeLeaderboardRecords(incoming);
    const afterSig = after.map((r) => `${r.username.toLowerCase()}:${Number(r.cps).toFixed(2)}`).join('|');
    return beforeSig !== afterSig;
  }

  private initPrimaryMqtt() {
    try {
      const clientId = `cps_p_${Math.random().toString(36).substring(2, 9)}_${Date.now().toString(36)}`;
      const client = mqtt.connect(PRIMARY_BROKER, {
        clientId,
        clean: true,
        connectTimeout: 5000,
        reconnectPeriod: 2500,
        keepalive: 30,
      });
      this.primaryClient = client;

      client.on('connect', () => {
        this.isConnected = true;
        client.subscribe([PRIMARY_RETAINED_TOPIC, BACKUP_RETAINED_TOPIC, GOSSIP_TOPIC], { qos: 1 });
        this.flushPending();
        this.publishLeaderboardRetained();
        this.notifyListeners();
      });

      client.on('message', (topic, payloadBuf) => {
        this.handleMqttMessage(topic, payloadBuf);
      });

      client.on('close', () => {
        this.isConnected = Boolean(this.backupClient?.connected);
      });
    } catch (err) {
      console.warn('Primary MQTT init error:', err);
    }
  }

  private initBackupMqtt() {
    try {
      const clientId = `cps_b_${Math.random().toString(36).substring(2, 9)}_${Date.now().toString(36)}`;
      const client = mqtt.connect(BACKUP_BROKER, {
        clientId,
        clean: true,
        connectTimeout: 6000,
        reconnectPeriod: 3000,
        keepalive: 45,
      });
      this.backupClient = client;

      client.on('connect', () => {
        this.isConnected = true;
        client.subscribe([PRIMARY_RETAINED_TOPIC, BACKUP_RETAINED_TOPIC, GOSSIP_TOPIC], { qos: 1 });
        this.flushPending();
        this.publishLeaderboardRetained();
        this.notifyListeners();
      });

      client.on('message', (topic, payloadBuf) => {
        this.handleMqttMessage(topic, payloadBuf);
      });

      client.on('close', () => {
        this.isConnected = Boolean(this.primaryClient?.connected);
      });
    } catch (err) {
      console.warn('Backup MQTT init error:', err);
    }
  }

  private handleMqttMessage(topic: string, payloadBuf: any) {
    try {
      const parsed = JSON.parse(payloadBuf.toString());
      if (!parsed) return;

      // 1. Retained list or direct state array
      if (topic === PRIMARY_RETAINED_TOPIC || topic === BACKUP_RETAINED_TOPIC) {
        let records: GlobalLeaderboardRecord[] = [];
        if (Array.isArray(parsed)) {
          records = parsed;
        } else if (Array.isArray(parsed.records)) {
          records = parsed.records;
        }

        if (records.length > 0) {
          this.maxSeenGlobalCount = Math.max(this.maxSeenGlobalCount, records.length);
          const changed = this.mergeAndCheckChange(records);
          if (changed) this.notifyListeners();
        }
      }

      // 2. Gossip channel messages
      if (topic === GOSSIP_TOPIC) {
        if (parsed.type === 'GLOBAL_SCORE_ANNOUNCE' && parsed.record) {
          const changed = this.mergeAndCheckChange([parsed.record]);
          if (changed) this.notifyListeners();
        } else if (parsed.type === 'SYNC_LEADERBOARD_RECORDS' && Array.isArray(parsed.records)) {
          this.maxSeenGlobalCount = Math.max(this.maxSeenGlobalCount, parsed.records.length);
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
              } else if (this.backupClient?.connected) {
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

  private flushPending() {
    if (this.pendingBroadcasts.size === 0) return;
    const items = Array.from(this.pendingBroadcasts.values());
    this.pendingBroadcasts.clear();
    for (const item of items) {
      this.publishScorePayload(item);
    }
  }

  public requestPeerSync() {
    const syncReq = JSON.stringify({ type: 'REQUEST_LEADERBOARD_SYNC', timestamp: Date.now() });
    try {
      if (this.primaryClient?.connected) {
        this.primaryClient.publish(GOSSIP_TOPIC, syncReq, { qos: 0 });
      }
      if (this.backupClient?.connected) {
        this.backupClient.publish(GOSSIP_TOPIC, syncReq, { qos: 0 });
      }
    } catch {
      // ignore
    }

    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage({ type: 'REQUEST_LEADERBOARD_SYNC' });
      } catch {
        // ignore
      }
    }
  }

  public publishLeaderboardRetained() {
    const recs = getCachedLeaderboard();
    if (!recs || recs.length === 0) return; // Asla boş liste yayınlanmaz!

    // Koruma kalkanı: Eğer yereldeki sayı bugüne kadar gördüğümüz global sayıdan küçükse ezme!
    if (recs.length < this.maxSeenGlobalCount) return;

    const payload = JSON.stringify({
      type: 'LEADERBOARD_STATE',
      updatedAt: new Date().toISOString(),
      records: recs.slice(0, 50),
    });

    try {
      if (this.primaryClient?.connected) {
        this.primaryClient.publish(PRIMARY_RETAINED_TOPIC, payload, { retain: true, qos: 1 });
        this.primaryClient.publish(BACKUP_RETAINED_TOPIC, payload, { retain: true, qos: 1 });
      }
    } catch {
      // ignore
    }

    try {
      if (this.backupClient?.connected) {
        this.backupClient.publish(PRIMARY_RETAINED_TOPIC, payload, { retain: true, qos: 1 });
        this.backupClient.publish(BACKUP_RETAINED_TOPIC, payload, { retain: true, qos: 1 });
      }
    } catch {
      // ignore
    }
  }

  private publishScorePayload(record: GlobalLeaderboardRecord) {
    const updatedTopList = getCachedLeaderboard();
    this.maxSeenGlobalCount = Math.max(this.maxSeenGlobalCount, updatedTopList.length);

    const statePayload = JSON.stringify({
      type: 'LEADERBOARD_STATE',
      updatedAt: new Date().toISOString(),
      records: updatedTopList.slice(0, 50),
    });

    const feedPayload = JSON.stringify({
      type: 'GLOBAL_SCORE_ANNOUNCE',
      record,
    });

    let sent = false;
    try {
      if (this.primaryClient?.connected) {
        this.primaryClient.publish(PRIMARY_RETAINED_TOPIC, statePayload, { retain: true, qos: 1 });
        this.primaryClient.publish(BACKUP_RETAINED_TOPIC, statePayload, { retain: true, qos: 1 });
        this.primaryClient.publish(GOSSIP_TOPIC, feedPayload, { qos: 1 });
        sent = true;
      }
    } catch {
      // ignore
    }

    try {
      if (this.backupClient?.connected) {
        this.backupClient.publish(PRIMARY_RETAINED_TOPIC, statePayload, { retain: true, qos: 1 });
        this.backupClient.publish(BACKUP_RETAINED_TOPIC, statePayload, { retain: true, qos: 1 });
        this.backupClient.publish(GOSSIP_TOPIC, feedPayload, { qos: 1 });
        sent = true;
      }
    } catch {
      // ignore
    }

    if (!sent) {
      const key = record.username.toLowerCase();
      const prev = this.pendingBroadcasts.get(key);
      if (!prev || record.cps >= prev.cps) {
        this.pendingBroadcasts.set(key, record);
      }
    }

    if (this.localBroadcast) {
      try {
        this.localBroadcast.postMessage({ type: 'STATE_UPDATE', records: updatedTopList });
        this.localBroadcast.postMessage({ type: 'NEW_SCORE', payload: record });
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

    this.publishScorePayload(record);
    this.notifyListeners();
  }
}

export const globalLeaderboardService = new GlobalLeaderboardService();
