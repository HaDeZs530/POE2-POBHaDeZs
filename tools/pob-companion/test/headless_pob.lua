-- Stands in for the PoB window in the companion tests: the real PoB engine with the real AI bridge, on a synthetic build.
-- Run from src: luajit ../tools/pob-companion/test/headless_pob.lua <scratch folder/>
-- Creating <scratch>edit changes the build once (as the user would); <scratch>stop ends the process.
local scratch = assert(arg[1])
package.path = "../runtime/lua/?.lua;../runtime/lua/?/init.lua;" .. package.path
local realGetenv = os.getenv
os.getenv = function(key) if key == "POB_AI_BRIDGE" then return "1" end return realGetenv(key) end
local realPrint = print
print = function() end
dofile("HeadlessWrapper.lua")
print = realPrint
local ffi = require("ffi")
ffi.cdef("int usleep(unsigned int);")

local bridge = assert(__mainObject__.main.aiBridge)
bridge.dir = scratch
bridge.requestPath = scratch .. "request.json"
bridge.pollInterval = 0
newBuild()
build.buildName = "Synthetic Secret Name"
build.dbFileName = "C:/Users/someone/Builds/Synthetic Secret Name.xml"
runCallback("OnFrame")

local function send(command, args)
	local state = bridge:State()
	bridge:Handle({ id = "setup-" .. command .. tostring(math.random()), command = command, args = args, expect = { build = state.build, revision = state.revision } })
	runCallback("OnFrame")
	runCallback("OnFrame")
end
send("add_item", { text = "Rarity: RARE\nSynthetic Amulet\nBloodstone Amulet\nImplicits: 0\n+200 to Spirit\n+100 to maximum Life" })
send("set_spectre_cost", { minion = "Swarming Wasp", cost = 10 })
os.remove(scratch .. "spectre-cost-overrides.json")

local function exists(name)
	local file = io.open(scratch .. name, "rb")
	if file then file:close() end
	return file ~= nil
end
local file = assert(io.open(scratch .. "ready", "wb"))
file:write(build:SaveDB("x"))
file:close()
local life = 100
while not exists("stop") do
	if exists("edit") then
		os.remove(scratch .. "edit")
		life = life + 10
		build.configTab.input.customMods = "+" .. life .. " to maximum Life"
		build.configTab:BuildModList()
		build.buildFlag = true
	end
	runCallback("OnFrame")
	ffi.C.usleep(10000)
end
file = assert(io.open(scratch .. "final", "wb"))
file:write(build:SaveDB("x"))
file:close()
