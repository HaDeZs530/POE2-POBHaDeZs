-- Self-test for the AI bridge. Run from the src folder with LuaJIT:
--   luajit ../tools/pob-mcp/test/bridge_selftest.lua <empty scratch folder ending in />
-- It drives the bridge through its request/response files against a headless PoB.
local scratch = assert(arg[1], "usage: bridge_selftest.lua <scratch folder/>")
package.path = "../runtime/lua/?.lua;../runtime/lua/?/init.lua;" .. package.path
local realGetenv = os.getenv
os.getenv = function(key) if key == "POB_AI_BRIDGE" then return "1" end return realGetenv(key) end
local realPrint = print
print = function() end
dofile("HeadlessWrapper.lua")
print = realPrint

local dkjson = require "dkjson"
local main = __mainObject__.main
local bridge = assert(main.aiBridge, "bridge did not load")
bridge.dir = scratch
bridge.requestPath = scratch .. "request.json"
bridge.pollInterval = 0
assert(main.disableDevAutoSave == true, "dev auto-save must be off while the bridge is on")

local function readAll(path)
	local file = assert(io.open(path, "rb"))
	local text = file:read("*a")
	file:close()
	return text
end

local count = 0
local function send(request)
	local file = assert(io.open(bridge.requestPath, "wb"))
	file:write(dkjson.encode(request))
	file:close()
	for _ = 1, 6 do runCallback("OnFrame") end
	return dkjson.decode(readAll(scratch .. "response-" .. request.id .. ".json"))
end
local function call(command, args, expect)
	count = count + 1
	local state = bridge:State()
	return send({ id = "t" .. count, command = command, args = args or { }, expect = expect or { build = state.build, revision = state.revision } })
end
local passed = 0
local function check(name, condition, detail)
	if not condition then
		error("FAILED: " .. name .. (detail and (" -- " .. tostring(detail)) or ""), 2)
	end
	passed = passed + 1
	print("ok   " .. name)
end

-- A small saved build on disk, so "the file is never touched" can be checked byte for byte
newBuild()
local buildPath = scratch .. "selftest.xml"
do
	local file = assert(io.open(buildPath, "wb"))
	file:write(build:SaveDB("selftest"))
	file:close()
end
local diskOriginal = readAll(buildPath)
main:SetMode("BUILD", buildPath, "selftest")
runCallback("OnFrame")
build = main.modes["BUILD"]
local amulet = "Rarity: RARE\nSelftest Amulet\nBloodstone Amulet\nImplicits: 0\n+200 to Spirit"

check("build opens from file", call("status").state.build:find("selftest", 1, true))
check("add group", call("add_group", { label = "Minions" }).ok)
check("unknown gem is refused", call("add_gem", { group = 1, name = "Not A Real Gem" }).ok == false)
check("add gem", call("add_gem", { group = 1, name = "Skeletal Cleric" }).ok)
local added = call("add_item", { text = amulet })
check("add and equip item", added.ok and added.result.applied.slot == "Amulet" and added.result.stats.Spirit == 200)
local one = call("set_gem", { group = 1, gem = 1, count = 1 })
local three = call("set_gem", { group = 1, gem = "Skeletal Cleric", count = 3 })
check("gem count drives Spirit reservation", one.ok and three.ok and three.result.stats.SpiritUnreserved < one.result.stats.SpiritUnreserved)
check("config option is set", call("set_config", { values = { enemyIsBoss = "Pinnacle" } }).ok and build.configTab.input.enemyIsBoss == "Pinnacle")
-- Spectre monster selection and modifier listing
local found = call("find_minion", { match = "swarming wasp" })
check("find a spectre monster", found.ok and found.result.minions[1] and found.result.minions[1].name == "Swarming Wasp")
check("add a spectre gem", call("add_group", { label = "Spectres" }).ok and call("add_gem", { group = 2, name = "Spectre: {0}" }).ok)
local wasp = call("set_gem", { group = 2, gem = 1, minion = "Swarming Wasp", count = 1 })
local spectreGem = build.skillsTab.socketGroupList[2].gemList[1]
check("choose the spectre's monster by name", wasp.ok and spectreGem.skillMinion == found.result.minions[1].id and spectreGem.nameSpec == "Spectre: Swarming Wasp" and isValueInArray(build.spectreList, spectreGem.skillMinion))
local harvester = call("set_gem", { group = 2, gem = 1, minion = "Plague Harvester" })
check("a different monster costs different Spirit", harvester.ok and harvester.result.stats.SpiritReserved ~= wasp.result.stats.SpiritReserved, tostring(wasp.ok and wasp.result.stats.SpiritReserved) .. " vs " .. tostring(harvester.ok and harvester.result.stats.SpiritReserved))
local before = call("set_gem", { group = 2, gem = 1, minion = "Swarming Wasp" }).result.stats.SpiritReserved
local cheaper = call("set_spectre_cost", { minion = "Swarming Wasp", cost = 10 })
check("spectre cost override changes reservation and is reported", cheaper.ok and cheaper.result.stats.SpiritReserved < before and #call("status").result.spectreCostOverrides == 1)
local restored = call("set_spectre_cost", { minion = "Swarming Wasp" })
check("spectre cost override can be removed", restored.ok and restored.result.stats.SpiritReserved == before and #call("status").result.spectreCostOverrides == 0)
check("unknown monster is refused", call("set_gem", { group = 2, gem = 1, minion = "Not A Monster" }).ok == false)
call("set_main_skill", { group = 2 })
local mods = call("list_mods", { actor = "minion", names = { "Damage", "Speed" } })
check("list modifiers on the selected minion skill", mods.ok and type(mods.result.mods) == "table", mods.ok and (#mods.result.mods .. " mods") or (mods.error and mods.error.message))
call("set_main_skill", { group = 1 })
check("remove the spectre group", call("remove_group", { group = 2 }).ok)
check("unknown config option is refused", call("set_config", { values = { notAnOption = true } }).error.code == "invalid_args")
check("no arbitrary commands", call("run_lua", { code = "os.exit()" }).error.code == "unknown_command")

-- Unsaved edits survive a preview and a clear
check("build has unsaved edits", bridge:State().unsaved == true)
local xmlBefore = build:SaveDB("x")
local preview = call("preview", { label = "candidate", show = false, changes = {
	{ command = "set_gem", args = { group = 1, gem = 1, count = 1 } },
	{ command = "add_item", args = { text = "Rarity: RARE\nBetter Amulet\nBloodstone Amulet\nImplicits: 0\n+250 to Spirit" } },
} })
check("preview reports the difference", preview.ok and preview.result.delta.Spirit == 50 and preview.result.delta.SpiritUnreserved > 50)
check("preview leaves the open build alone", build:SaveDB("x") == xmlBefore and #build.compareTab.compareEntries == 1)
check("clear preview", call("clear_preview").ok and #build.compareTab.compareEntries == 0)
check("unsaved edits survive preview and clear", build:SaveDB("x") == xmlBefore and bridge:State().unsaved == true)

-- Engine failure: a bad item returns an error and adds no entry
local bad = call("preview", { label = "bad", changes = { { command = "add_item", args = { text = "this is not an item" } } } })
check("bad item in a preview is an error and adds nothing", bad.ok == false and #build.compareTab.compareEntries == 0 and build:SaveDB("x") == xmlBefore)

-- Stale command
local state = bridge:State()
local stale = call("set_gem", { group = 1, gem = 1, count = 9 }, { build = state.build, revision = state.revision - 1 })
check("stale command is refused", stale.error.code == "stale" and build:SaveDB("x") == xmlBefore)
check("edit without expect is refused", send({ id = "noexpect", command = "set_gem", args = { group = 1, gem = 1, count = 9 } }).error.code == "missing_expect")

-- Wrong build
local wrong = call("set_gem", { group = 1, gem = 1, count = 9 }, { build = "some other build", revision = state.revision })
check("command for a different build is refused", wrong.error.code == "wrong_build" and build:SaveDB("x") == xmlBefore)

-- Duplicate request
local request = { id = "dup", command = "set_gem", args = { group = 1, gem = 1, count = 2 }, expect = { build = state.build, revision = state.revision } }
local first = send(request)
local revisionAfterFirst = bridge:State().revision
local second = send(request)
check("duplicate request runs once", first.ok and second.ok and second.duplicate == true and bridge:State().revision == revisionAfterFirst)

-- Apply and undo
call("preview", { label = "apply me", show = false, changes = { { command = "set_gem", args = { group = 1, gem = 1, count = 1 } } } })
local applied = call("apply_preview", { label = "apply me" })
check("apply preview changes the open build", applied.ok and build.skillsTab.socketGroupList[1].gemList[1].count == 1 and #build.compareTab.compareEntries == 0)
check("undo reverses it", call("undo", { tab = "skills" }).ok and build.skillsTab.socketGroupList[1].gemList[1].count == 2)

-- Original XML on disk is unchanged, and a save happens only when asked
check("build file on disk is untouched", readAll(buildPath) == diskOriginal and diskOriginal ~= build:SaveDB("x"))
-- Dev builds save the open build on close unless dev auto-save is off; the bridge turns it off
launch.devMode = true
runCallback("OnExit")
check("closing a dev build does not save", readAll(buildPath) == diskOriginal)

print(passed .. " checks passed")
