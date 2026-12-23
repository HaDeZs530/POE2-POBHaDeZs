import { readReply } from "./observation.js";

// The Worker answers Codex within 10 seconds; this leaves a second for everything around the reading.
export const READ_DEADLINE_MS = 9_000;

// Close codes the companion understands.
export const CLOSE = { replaced: 4000, expired: 4001, revoked: 4003 };

// Holds the PCs' outgoing connections and passes Codex's questions down them. It sleeps while nothing happens.
// Build numbers only pass through memory on their way to Codex. The only thing stored is the time to close connections.
export class DeviceHub {
	constructor(ctx) {
		this.ctx = ctx;
		this.pending = new Map(); // request ID -> { socket, finish }
		this.reading = null;
		// Answered by Cloudflare without waking the hub
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	// Only the Worker can call this, after it has checked who is asking.
	async fetch(request) {
		if (new URL(request.url).pathname === "/connect") {
			return this.connect(JSON.parse(request.headers.get("X-Connection")));
		}
		const clientIds = await request.json();
		// Questions that arrive together share one reading
		this.reading ??= this.read(clientIds).finally(() => (this.reading = null));
		const now = Date.now();
		return Response.json((await this.reading).map(({ device, receivedAt, observation }) => ({
			device,
			ageSeconds: Math.max(0, Math.floor((now - receivedAt) / 1000)),
			...observation,
		})));
	}

	async connect(connection) {
		for (const socket of this.ctx.getWebSockets(connection.device)) this.drop(socket, CLOSE.replaced, "replaced");
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server, [connection.device]);
		server.serializeAttachment(connection);
		await this.scheduleExpiry();
		return new Response(null, { status: 101, webSocket: client });
	}

	async read(clientIds) {
		const sockets = this.liveSockets().filter((socket) => {
			const { device, clientId } = socket.deserializeAttachment();
			if (clientId === clientIds[device]) return true;
			this.drop(socket, CLOSE.revoked, "revoked");
			return false;
		});
		const answers = await Promise.all(sockets.map((socket) => this.ask(socket)));
		return answers.filter(Boolean).sort((a, b) => (a.device < b.device ? -1 : 1));
	}

	// Resolves to null when the PC has nothing to report, disconnects or takes too long.
	ask(socket) {
		const id = crypto.randomUUID().replaceAll("-", "");
		return new Promise((resolve) => {
			const finish = (observation) => {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve(observation && { device: socket.deserializeAttachment().device, receivedAt: Date.now(), observation });
			};
			const timer = setTimeout(() => finish(null), READ_DEADLINE_MS);
			this.pending.set(id, { socket, finish });
			try {
				socket.send(JSON.stringify({ type: "read", id }));
			} catch {
				finish(null);
			}
		});
	}

	// Each request ID works once, before its deadline, on the connection it was sent to. Anything else is ignored.
	webSocketMessage(socket, message) {
		const reply = readReply(message);
		const question = reply && this.pending.get(reply.id);
		if (question && question.socket === socket) question.finish(reply.observation);
	}

	webSocketClose(socket) {
		this.abandon(socket);
	}

	webSocketError(socket) {
		this.abandon(socket);
	}

	async alarm() {
		await this.scheduleExpiry();
	}

	// The open connections, after closing any whose time is up.
	liveSockets() {
		return this.ctx.getWebSockets().filter((socket) => {
			if (socket.readyState !== WebSocket.OPEN) return false;
			if (socket.deserializeAttachment().expires > Date.now()) return true;
			this.drop(socket, CLOSE.expired, "expired");
			return false;
		});
	}

	async scheduleExpiry() {
		const times = this.liveSockets().map((socket) => socket.deserializeAttachment().expires);
		if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
	}

	drop(socket, code, reason) {
		this.abandon(socket);
		socket.close(code, reason);
	}

	abandon(socket) {
		for (const question of [...this.pending.values()]) {
			if (question.socket === socket) question.finish(null);
		}
	}
}
