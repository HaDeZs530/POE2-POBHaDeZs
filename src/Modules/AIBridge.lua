-- Path of Building
--
-- Module: AI Bridge
-- Opt-in local control channel for an AI assistant (fork-only; not part of upstream PoB).
-- Polls a request file once per tick, runs one whitelisted command against the open build,
-- and writes a response file. There is no network listener and no way to run arbitrary code.
--
-- Protocol (all files live in <userPath>/ai-bridge/):
--   request.json          written by the client (write to a temp name, then rename)
--   response-<id>.json    written by PoB (temp name, then rename)
-- Request:  { id = "<unique>", command = "<name>", args = { ... }, expect = { build = "<fingerprint>", revision = <n> } }
-- Response: { id, ok, result | error = { code, message }, state = { build, revision, unsaved, ... } }
--
local dkjson = require "dkjson"
local t_insert = table.insert
local t_remove = table.remove

local bridge = {
	enabled = false,
	pollInterval = 100, -- ms between checks of the request file
	lastPoll = 0,
	recent = { }, -- request id -> encoded response, for duplicate suppression
	recentOrder = { },
	previews = { }, -- label -> { entry = CompareEntry, changes = { ... } }
	log = { },
}

local commands = LoadModule("Modules/AIBridgeCommands", bridge)

local function readFile(path)
	local file = io.open(path, "rb")
	if not file then
		return nil
	end
	local text = file:read("*a")
	file:close()
	return text
end

local function writeFileAtomic(path, text)
	local tmp = path .. ".tmp"
	local file, err = io.open(tmp, "wb")
	if not file then
		return nil, err
	end
	file:write(text)
	file:close()
	os.remove(path)
	return os.rename(tmp, path)
end

-- Identifies which build is open, so a client that thinks it is editing build A is refused when build B is open
function bridge:Fingerprint(build)
	return (build.dbFileName or "<unsaved>") .. "|" .. (build.buildName or "")
end

function bridge:GetBuild()
	if main.mode ~= "BUILD" then
		return nil
	end
	local build = main.modes["BUILD"]
	if not build or not build.targetVersion or not build.calcsTab or not build.calcsTab.mainOutput then
		return nil
	end
	return build
end

function bridge:State()
	local build = self:GetBuild()
	if not build then
		return { mode = main.mode, buildOpen = false }
	end
	return {
		mode = main.mode,
		buildOpen = true,
		build = self:Fingerprint(build),
		buildName = build.buildName,
		revision = build.outputRevision,
		unsaved = build.unsaved and true or false,
		viewMode = build.viewMode,
		popupOpen = main.popups[1] and true or false,
	}
end

function bridge:Init()
	if not main.userPath then
		return
	end
	self.dir = main.userPath .. "ai-bridge/"
	MakeDir(self.dir)
	self.requestPath = self.dir .. "request.json"
	-- A request left over from a previous session was written against state that no longer exists
	os.remove(self.requestPath)
	self.enabled = true
	-- Dev builds save the open build when it is closed; the assistant must never cause a save the user did not ask for
	main.disableDevAutoSave = true
	if not APP_NAME:match("AI bridge") then
		APP_NAME = APP_NAME .. " [AI bridge on]"
		SetWindowTitle(APP_NAME)
	end
	-- The engine only runs frames while the window is focused, the cursor is over it, a subscript is running,
	-- or a coroutine is suspended. Holding one suspended coroutine keeps the bridge answering in the background.
	self.keepAwake = coroutine.create(function()
		while true do
			coroutine.yield()
		end
	end)
	coroutine.resume(self.keepAwake)
	-- With the coroutine held the engine no longer idles between frames, so idle the bridge's own way (see OnFrame)
	local ok, ffi = pcall(require, "ffi")
	if ok and ffi.os == "Windows" then
		pcall(ffi.cdef, "void Sleep(uint32_t dwMilliseconds);")
		local sleepOk, sleep = pcall(function() return ffi.C.Sleep end)
		if sleepOk then
			self.sleep = sleep
		end
	end
	ConPrintf("AI bridge enabled, watching %s", self.requestPath)
end

-- True when the mouse is outside the window, i.e. the user is not working in PoB with the mouse right now
local function cursorOutsideWindow()
	local x, y = GetCursorPos()
	local width, height = GetScreenSize()
	return x < 0 or y < 0 or x >= width or y >= height
end

local function errorResponse(id, code, message)
	return { id = id, ok = false, error = { code = code, message = message } }
end

function bridge:Remember(id, encoded)
	self.recent[id] = encoded
	t_insert(self.recentOrder, id)
	if #self.recentOrder > 200 then
		self.recent[t_remove(self.recentOrder, 1)] = nil
	end
end

function bridge:Respond(response)
	response.state = self:State()
	local encoded = dkjson.encode(response, { indent = false })
	if response.id then
		self:Remember(response.id, encoded)
		local safeId = tostring(response.id):gsub("[^%w%-_]", "_")
		local ok, err = writeFileAtomic(self.dir .. "response-" .. safeId .. ".json", encoded)
		if not ok then
			ConPrintf("AI bridge: could not write response: %s", tostring(err))
		end
	end
	return response
end

-- Runs one decoded request. Returns the response table, or nil when the response is deferred until
-- the build has recalculated (see bridge.pending).
function bridge:Handle(request)
	if type(request) ~= "table" or type(request.id) ~= "string" or request.id == "" then
		return self:Respond(errorResponse(type(request) == "table" and tostring(request.id or "invalid") or "invalid", "bad_request", "Request must be a JSON object with a string 'id'"))
	end
	local id = request.id
	if self.recent[id] then
		-- Same request delivered twice: do not run it again
		local response = dkjson.decode(self.recent[id])
		response.duplicate = true
		local safeId = id:gsub("[^%w%-_]", "_")
		writeFileAtomic(self.dir .. "response-" .. safeId .. ".json", dkjson.encode(response))
		return response
	end
	if request.command == "reload_commands" then
		-- Development aid: re-reads this fork's own command file from disk so new commands work without restarting PoB.
		-- It loads only Modules/AIBridgeCommands.lua; a request cannot name any other file or pass code.
		local ok, loaded = pcall(LoadModule, "Modules/AIBridgeCommands", bridge)
		if not ok or type(loaded) ~= "table" then
			return self:Respond(errorResponse(id, "reload_failed", tostring(loaded)))
		end
		commands = loaded
		local count = 0
		for _ in pairs(commands) do count = count + 1 end
		return self:Respond({ id = id, ok = true, result = { commands = count } })
	end
	local command = commands[request.command]
	if not command then
		return self:Respond(errorResponse(id, "unknown_command", "Unknown command '" .. tostring(request.command) .. "'"))
	end
	local args = type(request.args) == "table" and request.args or { }
	local build
	if not command.noBuild then
		build = self:GetBuild()
		if not build then
			return self:Respond(errorResponse(id, "no_build", "No build is open in Path of Building"))
		end
		if command.mutates then
			if main.popups[1] then
				return self:Respond(errorResponse(id, "popup_open", "A popup is open in Path of Building; close it first"))
			end
			local expect = request.expect
			if type(expect) ~= "table" or expect.build == nil or expect.revision == nil then
				return self:Respond(errorResponse(id, "missing_expect", "Commands that change the build must send expect = { build, revision } from the latest state"))
			end
			if expect.build ~= self:Fingerprint(build) then
				return self:Respond(errorResponse(id, "wrong_build", "A different build is open than the one this command was written for"))
			end
			if expect.revision ~= build.outputRevision then
				return self:Respond(errorResponse(id, "stale", "The build has changed since this command was prepared; read it again first"))
			end
		end
	end
	local ok, result, deferred = pcall(command.run, build, args, bridge)
	if not ok then
		return self:Respond(errorResponse(id, "command_failed", tostring(result)))
	end
	if type(result) == "table" and result.__error then
		return self:Respond(errorResponse(id, result.code or "invalid_args", result.message))
	end
	if command.mutates then
		t_insert(self.log, 1, { id = id, command = request.command, args = args })
		self.log[51] = nil
	end
	if deferred then
		-- The command changed the build; answer after PoB has recalculated so the result carries fresh numbers
		self.pending = { id = id, finish = deferred, result = result, frames = 0 }
		return nil
	end
	return self:Respond({ id = id, ok = true, result = result })
end

function bridge:FinishPending()
	local pending = self.pending
	local build = self:GetBuild()
	pending.frames = pending.frames + 1
	if build and build.buildFlag and pending.frames < 5 then
		return -- not recalculated yet
	end
	self.pending = nil
	if not build then
		return self:Respond(errorResponse(pending.id, "no_build", "The build was closed before the command finished"))
	end
	local ok, result = pcall(pending.finish, build, pending.result)
	if not ok then
		return self:Respond(errorResponse(pending.id, "command_failed", tostring(result)))
	end
	return self:Respond({ id = pending.id, ok = true, result = result })
end

function bridge:OnFrame()
	if not self.enabled then
		return
	end
	-- Kept on every frame so the Options popup cannot switch dev auto-save back on while the bridge is running
	main.disableDevAutoSave = true
	if self.sleep and not self.pending and cursorOutsideWindow() then
		-- Background idle: about 30 checks a second instead of redrawing at the full frame rate
		self.sleep(30)
	end
	if self.pending then
		self:FinishPending()
		return
	end
	local now = GetTime()
	if now - self.lastPoll < self.pollInterval and not self.pollNow then
		return
	end
	self.lastPoll = now
	self.pollNow = nil
	local text = readFile(self.requestPath)
	if not text then
		return
	end
	os.remove(self.requestPath)
	local request, _, err = dkjson.decode(text)
	if not request then
		ConPrintf("AI bridge: unreadable request: %s", tostring(err))
		return
	end
	self:Handle(request)
end

return bridge
