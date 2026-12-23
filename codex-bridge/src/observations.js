export const MAX_AGE_MS = 60_000;
const MAX_BODY_BYTES = 32_768;
const MAX_OVERRIDES = 200;

const isCount = (value) => Number.isSafeInteger(value) && value >= 1;
const isStat = (value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9;
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);

const OVERRIDE_FIELDS = {
	id: matches(/^Metadata\/Monsters\/[A-Za-z0-9_\/-]{1,160}$/),
	cost: isStat,
	pobCost: isStat,
};

const FIELDS = {
	session: matches(/^[0-9a-f]{32}$/),
	buildId: matches(/^[0-9a-f]{32}$/),
	sha: matches(/^[0-9a-f]{40}$/),
	unsaved: (value) => typeof value === "boolean",
	sequence: isCount,
	revision: isCount,
	level: (value) => Number.isInteger(value) && value >= 1 && value <= 100,
	Life: isStat,
	EnergyShield: isStat,
	Spirit: isStat,
	SpiritUnreserved: isStat,
	overrides: (value) =>
		Array.isArray(value) && value.length <= MAX_OVERRIDES && value.every((entry) => hasExactly(entry, OVERRIDE_FIELDS)),
};

// Unknown fields are refused, so nothing outside this list can be stored by accident.
function hasExactly(value, fields) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const names = Object.keys(fields);
	return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name) && fields[name](value[name]));
}

// Returns the observation, or null when the body is not exactly one valid observation.
export async function readObservation(request) {
	if (!/^application\/json\s*(;|$)/i.test(request.headers.get("Content-Type") ?? "")) return null;
	if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return null;
	try {
		const text = await request.text();
		if (text.length > MAX_BODY_BYTES) return null;
		const observation = JSON.parse(text);
		return hasExactly(observation, FIELDS) ? observation : null;
	} catch {
		return null;
	}
}

// One statement, so two requests cannot both pass the check. Returns false for a sequence that is not newer
// than the last one, and for a session that a later session has replaced.
export async function storeObservation(db, device, observation, now) {
	const row = await db
		.prepare(
			`INSERT INTO observations (device, session, sequence, received_at, body) VALUES (?1, ?2, ?3, ?4, ?5)
			ON CONFLICT (device, session) DO UPDATE
			SET sequence = excluded.sequence, received_at = excluded.received_at, body = excluded.body
			WHERE excluded.sequence > observations.sequence AND observations.body IS NOT NULL
			RETURNING id`,
		)
		.bind(device, observation.session, observation.sequence, now, JSON.stringify(observation))
		.first();
	return row !== null;
}

export async function currentObservations(db, now) {
	const { results } = await db
		.prepare("SELECT device, received_at, body FROM observations WHERE body IS NOT NULL AND received_at > ?1 ORDER BY device")
		.bind(now - MAX_AGE_MS)
		.all();
	return results.map((row) => ({
		device: row.device,
		ageSeconds: Math.max(0, Math.floor((now - row.received_at) / 1000)),
		...JSON.parse(row.body),
	}));
}
