const MAX_MESSAGE_LENGTH = 32_768;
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

// Unknown fields are refused, so nothing outside this list can reach Codex by accident.
function hasExactly(value, fields) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const names = Object.keys(fields);
	return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name) && fields[name](value[name]));
}

// Reads one message from a PC: { id, observation }, where observation is null when the PC has nothing to report
// or sent anything other than exactly one valid observation. Returns null when the message itself is malformed.
export function readReply(message) {
	if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) return null;
	let reply;
	try {
		reply = JSON.parse(message);
	} catch {
		return null;
	}
	if (typeof reply !== "object" || reply === null || typeof reply.id !== "string") return null;
	return { id: reply.id, observation: hasExactly(reply.observation, FIELDS) ? reply.observation : null };
}
