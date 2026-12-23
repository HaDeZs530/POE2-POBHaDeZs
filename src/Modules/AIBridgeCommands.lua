-- Path of Building
--
-- Module: AI Bridge Commands
-- The fixed list of commands the AI bridge accepts (fork-only; not part of upstream PoB).
-- Every edit calls the same functions the UI controls call, so the window updates as if the user had clicked.
--
-- "edits" change a build-like object (the open build, or a CompareEntry used as a preview).
-- "commands" are what a request can name; each edit is also exposed as a command.
--
local bridge = ...
local t_insert = table.insert
local t_remove = table.remove
local configOptions = require("Modules.ConfigOptions")

local function fail(message, code)
	return { __error = true, message = message, code = code }
end

local function stripColours(text)
	return (tostring(text):gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
end

local function isPrimary(b)
	return b == main.modes["BUILD"]
end

--
-- Reading
--

local summaryKeys = {
	"Life", "LifeUnreserved", "LifeUnreservedPercent", "Mana", "ManaUnreserved", "ManaUnreservedPercent",
	"LifeReserved", "ManaReserved", "EnergyShield", "Spirit", "SpiritReserved", "SpiritUnreserved", "SpiritUnreservedPercent", "Ward",
	"Armour", "Evasion", "TotalEHP",
	"FireResist", "ColdResist", "LightningResist", "ChaosResist",
	"FireResistOverCap", "ColdResistOverCap", "LightningResistOverCap", "ChaosResistOverCap",
	"Str", "Dex", "Int", "ReqStr", "ReqDex", "ReqInt",
	"EffectiveLootRarityMod",
	"TotalDPS", "TotalDotDPS", "CombinedDPS", "FullDPS", "AverageDamage", "Speed", "CritChance",
}
local minionSummaryKeys = { "Life", "EnergyShield", "TotalDPS", "TotalDotDPS", "CombinedDPS", "AverageDamage", "Speed", "CritChance" }

local function pick(output, keys)
	local out = { }
	for _, key in ipairs(keys) do
		local val = output[key]
		if type(val) == "number" or type(val) == "boolean" then
			out[key] = val
		end
	end
	return out
end

local function summarize(b)
	local output = b.calcsTab.mainOutput
	local stats = pick(output, summaryKeys)
	if type(output.Minion) == "table" then
		stats.Minion = pick(output.Minion, minionSummaryKeys)
	end
	return stats
end

local function diffStats(base, new)
	local delta = { }
	for key, val in pairs(new) do
		if type(val) == "number" and type(base[key]) == "number" and val ~= base[key] then
			delta[key] = val - base[key]
		elseif type(val) == "table" and type(base[key]) == "table" then
			local sub = diffStats(base[key], val)
			if next(sub) then
				delta[key] = sub
			end
		end
	end
	return delta
end

local function describeGem(gem, index)
	local support = gem.gemData and gem.gemData.grantedEffect and gem.gemData.grantedEffect.support or false
	return {
		index = index,
		name = gem.nameSpec,
		level = gem.level,
		quality = gem.quality,
		enabled = gem.enabled and true or false,
		count = gem.count or 1,
		support = support and true or false,
		minion = gem.skillMinion,
		minionSkill = gem.skillMinionSkill,
		error = gem.errMsg and stripColours(gem.errMsg) or nil,
	}
end

local function describeGroup(b, group, index)
	local gems = { }
	for gemIndex, gem in ipairs(group.gemList) do
		gems[gemIndex] = describeGem(gem, gemIndex)
	end
	local activeSkills = { }
	for skillIndex, activeSkill in ipairs(group.displaySkillList or { }) do
		activeSkills[skillIndex] = stripColours(b.calcsTab.calcs.getActiveSkillDisplayName(activeSkill))
	end
	return {
		index = index,
		label = stripColours(group.displayLabel or group.label or ""),
		enabled = group.enabled and true or false,
		includeInFullDPS = group.includeInFullDPS and true or false,
		slot = group.slot,
		source = group.source, -- set when an item or passive grants the group
		groupCount = group.groupCount,
		isMain = b.mainSocketGroup == index,
		mainActiveSkill = group.mainActiveSkill or 1,
		activeSkills = activeSkills,
		gems = gems,
	}
end

local function describeSkills(b)
	local groups = { }
	for index, group in ipairs(b.skillsTab.socketGroupList) do
		groups[index] = describeGroup(b, group, index)
	end
	return groups
end

local function describeItems(b, includeText)
	local itemsTab = b.itemsTab
	local slots = { }
	local equippedIn = { }
	for _, slot in ipairs(itemsTab.orderedSlots) do
		if slot.selItemId and slot.selItemId ~= 0 then
			t_insert(slots, { slot = slot.slotName, itemId = slot.selItemId, jewelSocket = slot.nodeId and true or nil })
			equippedIn[slot.selItemId] = slot.slotName
		end
	end
	local items = { }
	for _, id in ipairs(itemsTab.itemOrderList) do
		local item = itemsTab.items[id]
		if item then
			t_insert(items, {
				id = id,
				name = stripColours(item.name or ""),
				base = item.baseName,
				rarity = item.rarity,
				type = item.type,
				equippedIn = equippedIn[id],
				text = includeText and item:BuildRaw() or nil,
			})
		end
	end
	return { weaponSet = itemsTab.activeItemSet and itemsTab.activeItemSet.weaponSet or 1, slots = slots, items = items }
end

local function describeConfig(b)
	local input = { }
	for var, val in pairs(b.configTab.input) do
		if type(val) == "number" or type(val) == "boolean" or type(val) == "string" then
			input[var] = val
		end
	end
	return input
end

--
-- Lookups shared by the edits
--

local function findGroup(b, ref)
	local list = b.skillsTab.socketGroupList
	local index = tonumber(ref)
	if index and list[index] then
		return list[index], index
	end
	return nil, nil, fail("No socket group " .. tostring(ref) .. " (the build has " .. #list .. ")")
end

local function findGem(group, ref)
	local index = tonumber(ref)
	if index and group.gemList[index] then
		return group.gemList[index], index
	end
	if type(ref) == "string" then
		for gemIndex, gem in ipairs(group.gemList) do
			if gem.nameSpec and gem.nameSpec:lower() == ref:lower() then
				return gem, gemIndex
			end
		end
	end
	return nil, nil, fail("No gem '" .. tostring(ref) .. "' in that socket group")
end

local function findItem(b, ref)
	local item = b.itemsTab.items[tonumber(ref) or -1]
	if not item then
		return nil, fail("No item with id " .. tostring(ref))
	end
	return item
end

local function findSlot(b, name)
	local slot = b.itemsTab.slots[name or ""]
	if not slot then
		return nil, fail("No item slot named '" .. tostring(name) .. "'")
	end
	return slot
end

local function skillsChanged(b, group)
	local skillsTab = b.skillsTab
	if group then
		skillsTab:ProcessSocketGroup(group)
	end
	if isPrimary(b) then
		-- Show the group that was edited, with its controls refreshed
		local showGroup = group or skillsTab.displayGroup
		if showGroup and not isValueInArray(skillsTab.socketGroupList, showGroup) then
			showGroup = skillsTab.socketGroupList[1]
		end
		skillsTab:SetDisplayGroup(showGroup)
		local groupList = skillsTab.controls.groupList
		groupList.selIndex = showGroup and isValueInArray(skillsTab.socketGroupList, showGroup) or nil
		groupList.selValue = showGroup
	end
	skillsTab:AddUndoState()
	b.buildFlag = true
end

local function itemsChanged(b)
	b.itemsTab:PopulateSlots()
	b.itemsTab:AddUndoState()
	b.buildFlag = true
end

local configByVar
local function getConfigOption(var)
	if not configByVar then
		configByVar = { }
		for _, varData in ipairs(configOptions) do
			if varData.var then
				configByVar[varData.var] = varData
			end
		end
	end
	return configByVar[var]
end

local function describeConfigOption(b, varData)
	local out = {
		var = varData.var,
		label = type(varData.label) == "string" and stripColours(varData.label) or nil,
		type = varData.type,
		value = b.configTab.input[varData.var],
		tooltip = type(varData.tooltip) == "string" and stripColours(varData.tooltip) or nil,
	}
	if varData.type == "list" and type(varData.list) == "table" then
		out.choices = { }
		for _, entry in ipairs(varData.list) do
			t_insert(out.choices, { value = entry.val, label = stripColours(entry.label or tostring(entry.val)) })
		end
	end
	return out
end

-- Finds a spectre/companion monster by id or by name. Several monsters can share a name (variants with different
-- Spirit costs); `reservation` picks between them, otherwise the lowest id wins so the choice is stable.
local function findMonster(b, ref, reservation)
	if type(ref) ~= "string" or ref == "" then
		return nil, nil, fail("minion must be a monster id or name")
	end
	local spectres = b.data.spectres
	if spectres[ref] then
		return ref, spectres[ref]
	end
	local matches = { }
	for id, monster in pairs(spectres) do
		if monster.name and monster.name:lower() == ref:lower() and (not reservation or monster.spectreReservation == reservation) then
			t_insert(matches, id)
		end
	end
	if not matches[1] then
		return nil, nil, fail("PoB has no spectre or companion monster called '" .. ref .. "'; use find_minion to search")
	end
	table.sort(matches)
	return matches[1], spectres[matches[1]]
end

--
-- Edits
--

local edits = { }

-- Change fields of one gem: enabled, count, level, quality, enableGlobal1, enableGlobal2
function edits.set_gem(b, args)
	local group, groupIndex, err = findGroup(b, args.group)
	if not group then return err end
	local gem, gemIndex, gemErr = findGem(group, args.gem)
	if not gem then return gemErr end
	for _, field in ipairs({ "enabled", "enableGlobal1", "enableGlobal2" }) do
		if args[field] ~= nil then
			if type(args[field]) ~= "boolean" then return fail(field .. " must be true or false") end
			gem[field] = args[field]
		end
	end
	for _, field in ipairs({ "count", "level", "quality" }) do
		if args[field] ~= nil then
			local val = tonumber(args[field])
			if not val or val < 0 or (field ~= "quality" and field ~= "count" and val < 1) then return fail(field .. " must be a positive number") end
			gem[field] = val
		end
	end
	if args.minion ~= nil then
		-- Which monster a Spectre or Companion gem summons. The monster is added to the build's library if needed,
		-- the same as choosing it in the Spectre Library and then in the gem's minion dropdown.
		local isSpectre = gem.nameSpec and gem.nameSpec:match("^Spectre:")
		local isCompanion = gem.nameSpec and gem.nameSpec:match("^Companion:")
		if not isSpectre and not isCompanion then
			return fail("minion can only be set on a Spectre or Companion gem")
		end
		local id, monster, monsterErr = findMonster(b, args.minion, tonumber(args.reservation))
		if not id then return monsterErr end
		local library = isSpectre and b.spectreList or b.beastList
		if not isValueInArray(library, id) then
			t_insert(library, id)
		end
		gem.skillMinion = id
		gem.skillMinionCalcs = id
		gem.nameSpec = (isSpectre and "Spectre: " or "Companion: ") .. monster.name
		b.modFlag = true
	end
	skillsChanged(b, group)
	return { group = groupIndex, gem = describeGem(gem, gemIndex) }
end

function edits.add_gem(b, args)
	local group, groupIndex, err = findGroup(b, args.group)
	if not group then return err end
	if type(args.name) ~= "string" or args.name == "" then return fail("name is required") end
	local gem = {
		nameSpec = args.name,
		level = tonumber(args.level) or b.skillsTab.defaultGemLevel or 20,
		quality = tonumber(args.quality) or b.skillsTab.defaultGemQuality or 0,
		enabled = true, enableGlobal1 = true, enableGlobal2 = true,
		count = tonumber(args.count) or 1,
		new = args.level == nil, -- lets PoB pick the gem's natural level, as it does for a gem typed into a new slot
		corruptLevel = 0, corrupted = false,
	}
	-- Spectre and Companion gems are one gem each whose name is filled in with the monster; pick the monster with set_gem
	local lowerName = args.name:lower()
	if lowerName:match("^spectre") then
		gem.gemId = "Metadata/Items/Gems/SkillGemSummonSpectre"
		gem.nameSpec = "Spectre: {0}"
	elseif lowerName:match("^companion") then
		gem.gemId = "Metadata/Items/Gems/SkillGemSummonBeast"
		gem.nameSpec = "Companion: {0}"
	end
	t_insert(group.gemList, gem)
	b.skillsTab:ProcessSocketGroup(group)
	if gem.errMsg or not gem.gemData then
		t_remove(group.gemList)
		b.skillsTab:ProcessSocketGroup(group)
		return fail("PoB does not recognise a gem named '" .. args.name .. "'" .. (gem.errMsg and (": " .. stripColours(gem.errMsg)) or ""))
	end
	skillsChanged(b, group)
	return { group = groupIndex, gem = describeGem(gem, #group.gemList) }
end

function edits.remove_gem(b, args)
	local group, groupIndex, err = findGroup(b, args.group)
	if not group then return err end
	local gem, gemIndex, gemErr = findGem(group, args.gem)
	if not gem then return gemErr end
	t_remove(group.gemList, gemIndex)
	skillsChanged(b, group)
	return { group = groupIndex, removed = gem.nameSpec }
end

function edits.add_group(b, args)
	local group = { label = type(args.label) == "string" and args.label or "", enabled = true, gemList = { } }
	if args.slot ~= nil then
		if type(args.slot) ~= "string" then return fail("slot must be a slot name") end
		group.slot = args.slot
	end
	t_insert(b.skillsTab.socketGroupList, group)
	skillsChanged(b, group)
	return { group = #b.skillsTab.socketGroupList }
end

function edits.remove_group(b, args)
	local group, groupIndex, err = findGroup(b, args.group)
	if not group then return err end
	if group.source then
		return fail("That socket group is granted by '" .. stripColours(group.source) .. "' and cannot be deleted; disable it instead")
	end
	t_remove(b.skillsTab.socketGroupList, groupIndex)
	if b.mainSocketGroup > groupIndex or b.mainSocketGroup > #b.skillsTab.socketGroupList then
		b.mainSocketGroup = math.max(1, b.mainSocketGroup - 1)
	end
	skillsChanged(b)
	return { removed = groupIndex }
end

-- Change fields of a socket group: enabled, includeInFullDPS, label, groupCount
function edits.set_group(b, args)
	local group, groupIndex, err = findGroup(b, args.group)
	if not group then return err end
	for _, field in ipairs({ "enabled", "includeInFullDPS" }) do
		if args[field] ~= nil then
			if type(args[field]) ~= "boolean" then return fail(field .. " must be true or false") end
			group[field] = args[field]
		end
	end
	if args.label ~= nil then
		group.label = tostring(args.label)
	end
	if args.groupCount ~= nil then
		local val = tonumber(args.groupCount)
		if not val or val < 1 then return fail("groupCount must be 1 or more") end
		group.groupCount = val
	end
	skillsChanged(b, group)
	return { group = describeGroup(b, group, groupIndex) }
end

-- Choose what the sidebar shows: the socket group, the active skill within it, and for minion skills the minion and its attack
function edits.set_main_skill(b, args)
	local group, groupIndex, err = findGroup(b, args.group or b.mainSocketGroup)
	if not group then return err end
	b.mainSocketGroup = groupIndex
	if args.skill ~= nil then
		local skillIndex = tonumber(args.skill)
		if not skillIndex or not (group.displaySkillList and group.displaySkillList[skillIndex]) then
			return fail("That socket group has no active skill " .. tostring(args.skill))
		end
		group.mainActiveSkill = skillIndex
	end
	if args.minion ~= nil or args.minionSkill ~= nil then
		local activeSkill = group.displaySkillList and group.displaySkillList[group.mainActiveSkill or 1]
		local srcInstance = activeSkill and activeSkill.activeEffect and activeSkill.activeEffect.srcInstance
		if not srcInstance then
			return fail("The selected skill has no gem to set a minion on")
		end
		if args.minion ~= nil then
			if not b.data.minions[args.minion] then
				return fail("PoB has no minion with id '" .. tostring(args.minion) .. "'")
			end
			srcInstance.skillMinion = args.minion
			srcInstance.skillMinionCalcs = args.minion
		end
		if args.minionSkill ~= nil then
			local skillIndex = tonumber(args.minionSkill)
			if not skillIndex or skillIndex < 1 then return fail("minionSkill must be 1 or more") end
			srcInstance.skillMinionSkill = skillIndex
			srcInstance.skillMinionSkillCalcs = skillIndex
		end
	end
	b.modFlag = true
	b.buildFlag = true
	return { mainSocketGroup = groupIndex, mainActiveSkill = group.mainActiveSkill or 1 }
end

-- Add an item from item text (the same text PoB accepts when pasting an item) and, by default, equip it
function edits.add_item(b, args)
	if type(args.text) ~= "string" or args.text == "" then return fail("text is required") end
	local item = new("Item"):Item(args.text)
	if not item.base then
		return fail("PoB could not read that item text (unknown base type?)")
	end
	local itemsTab = b.itemsTab
	local slotName
	if args.equip ~= false then
		slotName = args.slot or item:GetPrimarySlot()
		local slot, slotErr = findSlot(b, slotName)
		if not slot then return slotErr end
		if not itemsTab:IsItemValidForSlot(item, slotName) then
			return fail("That item cannot go in slot '" .. slotName .. "'")
		end
	end
	itemsTab:AddItem(item, true)
	local replaced
	if slotName then
		local slot = itemsTab.slots[slotName]
		replaced = slot.selItemId ~= 0 and slot.selItemId or nil
		slot:SetSelItemId(item.id)
	end
	itemsChanged(b)
	return { itemId = item.id, name = stripColours(item.name or ""), slot = slotName, replacedItemId = replaced }
end

function edits.equip_item(b, args)
	local item, err = findItem(b, args.id)
	if not item then return err end
	local slotName = args.slot or item:GetPrimarySlot()
	local slot, slotErr = findSlot(b, slotName)
	if not slot then return slotErr end
	if not b.itemsTab:IsItemValidForSlot(item, slotName) then
		return fail("That item cannot go in slot '" .. slotName .. "'")
	end
	local replaced = slot.selItemId ~= 0 and slot.selItemId or nil
	slot:SetSelItemId(item.id)
	itemsChanged(b)
	return { itemId = item.id, slot = slotName, replacedItemId = replaced }
end

function edits.unequip(b, args)
	local slot, err = findSlot(b, args.slot)
	if not slot then return err end
	local previous = slot.selItemId ~= 0 and slot.selItemId or nil
	slot:SetSelItemId(0)
	itemsChanged(b)
	return { slot = args.slot, removedItemId = previous }
end

function edits.delete_item(b, args)
	local item, err = findItem(b, args.id)
	if not item then return err end
	b.itemsTab:DeleteItem(item)
	b.itemsTab:PopulateSlots()
	b.buildFlag = true
	return { deleted = item.id }
end

function edits.set_weapon_set(b, args)
	local set = tonumber(args.set)
	if not set or set < 1 or set > b.itemsTab:GetWeaponSetCount(b.calcsTab.mainEnv and b.calcsTab.mainEnv.modDB) then
		return fail("set must be a weapon set the build has (1 or 2)")
	end
	b.itemsTab.activeItemSet.weaponSet = set
	b.itemsTab:AddUndoState()
	b.buildFlag = true
	return { weaponSet = set }
end

-- Set and/or clear Configuration tab options. values = { var = value, ... }, clear = { "var", ... }
function edits.set_config(b, args)
	local configTab = b.configTab
	local input = configTab.configSets[configTab.activeConfigSetId].input
	local pending = { }
	for var, val in pairs(type(args.values) == "table" and args.values or { }) do
		local varData = getConfigOption(var)
		if not varData then return fail("No Configuration option named '" .. tostring(var) .. "'; use find_config to look options up") end
		if varData.type == "check" then
			if type(val) ~= "boolean" then return fail(var .. " is a checkbox; use true or false") end
		elseif varData.type == "count" or varData.type == "integer" or varData.type == "countAllowZero" or varData.type == "float" then
			val = tonumber(val)
			if not val then return fail(var .. " needs a number") end
		elseif varData.type == "list" then
			local valid = false
			for _, entry in ipairs(varData.list) do
				if entry.val == val then valid = true break end
			end
			if not valid then return fail("'" .. tostring(val) .. "' is not one of the choices for " .. var) end
		elseif varData.type == "text" then
			val = tostring(val)
		else
			return fail(var .. " is not an option that can be set")
		end
		pending[var] = val
	end
	local cleared = { }
	for _, var in ipairs(type(args.clear) == "table" and args.clear or { }) do
		if not getConfigOption(var) then return fail("No Configuration option named '" .. tostring(var) .. "'") end
		t_insert(cleared, var)
	end
	if not next(pending) and not cleared[1] then
		return fail("Nothing to change: give values and/or clear")
	end
	for var, val in pairs(pending) do
		input[var] = val
	end
	for _, var in ipairs(cleared) do
		input[var] = nil
	end
	configTab:UpdateControls()
	configTab:AddUndoState()
	configTab:BuildModList()
	b.buildFlag = true
	return { set = pending, cleared = cleared }
end

local function applyChanges(b, changes, discardedOnFailure)
	if type(changes) ~= "table" or not changes[1] then
		return nil, fail("changes must be a non-empty list of { command, args }")
	end
	local applied = { }
	for index, change in ipairs(changes) do
		local edit = type(change) == "table" and edits[change.command]
		if not edit then
			return nil, fail("Change " .. index .. ": '" .. tostring(type(change) == "table" and change.command) .. "' is not an edit command")
		end
		local result = edit(b, type(change.args) == "table" and change.args or { })
		if type(result) == "table" and result.__error then
			result.message = "Change " .. index .. " (" .. change.command .. "): " .. result.message
			if index > 1 and not discardedOnFailure then
				result.message = result.message .. " (the " .. (index - 1) .. " change(s) before it were applied)"
			end
			return nil, result
		end
		applied[index] = { command = change.command, result = result }
	end
	return applied
end

local function finishWithStats(b, info)
	return { applied = info, stats = summarize(b) }
end

--
-- Commands
--

local commands = { }

commands.status = {
	noBuild = true,
	run = function()
		local previews = { }
		for label in pairs(bridge.previews) do
			t_insert(previews, label)
		end
		local overrides = { }
		for id, cost in pairs(bridge.spectreCostOverrides or { }) do
			t_insert(overrides, { id = id, name = data.spectres[id] and data.spectres[id].name, cost = cost, pobCost = bridge.spectreCostOriginals[id] })
		end
		return { bridgeVersion = 1, previews = previews, spectreCostOverrides = overrides }
	end,
}

commands.get_build = {
	run = function(b, args)
		return {
			character = {
				class = b.spec and b.spec.curClassName,
				ascendancy = b.spec and b.spec.curAscendClassName,
				level = b.characterLevel,
			},
			skills = describeSkills(b),
			items = describeItems(b, args.includeItemText == true),
			config = describeConfig(b),
			stats = summarize(b),
		}
	end,
}

-- keys = { "Life", ... } for exact stats, or match = "spirit" to search stat names; minion = true reads the minion's stats
commands.get_stats = {
	run = function(b, args)
		local output = b.calcsTab.mainOutput
		if args.minion then
			output = type(output.Minion) == "table" and output.Minion or { }
		end
		if type(args.keys) == "table" then
			return pick(output, args.keys)
		elseif type(args.match) == "string" then
			local out = { }
			local needle = args.match:lower()
			for key, val in pairs(output) do
				if type(key) == "string" and (type(val) == "number" or type(val) == "boolean") and key:lower():find(needle, 1, true) then
					out[key] = val
				end
			end
			return out
		end
		return summarize(b)
	end,
}

commands.get_item = {
	run = function(b, args)
		local item
		if args.slot then
			local slot, err = findSlot(b, args.slot)
			if not slot then return err end
			item = b.itemsTab.items[slot.selItemId]
			if not item then return fail("Nothing is equipped in '" .. args.slot .. "'") end
		else
			local err
			item, err = findItem(b, args.id)
			if not item then return err end
		end
		return { id = item.id, name = stripColours(item.name or ""), text = item:BuildRaw() }
	end,
}

-- Search Configuration options by label, variable name or tooltip
commands.find_config = {
	run = function(b, args)
		local needle = type(args.match) == "string" and args.match:lower() or ""
		local out = { }
		for _, varData in ipairs(configOptions) do
			if varData.var then
				local hay = (varData.var .. " " .. (type(varData.label) == "string" and varData.label or "") .. " " .. (type(varData.tooltip) == "string" and varData.tooltip or "")):lower()
				if needle == "" or hay:find(needle, 1, true) then
					t_insert(out, describeConfigOption(b, varData))
					if #out >= 60 then break end
				end
			end
		end
		return { options = out, truncated = #out >= 60 }
	end,
}

-- Search the gems PoB knows by name, so add_gem can be given an exact name
commands.find_gem = {
	run = function(b, args)
		local needle = type(args.match) == "string" and args.match:lower() or ""
		local out = { }
		for _, gemData in pairs(b.data.gems) do
			local effect = gemData.grantedEffect
			if effect and not gemData.uniqueTriggered and not effect.fromItem and not effect.fromTree and gemData.name:lower():find(needle, 1, true) then
				t_insert(out, { name = gemData.name, support = effect.support and true or false, tags = gemData.tagString })
			end
		end
		table.sort(out, function(a, b) return a.name < b.name end)
		local truncated = #out > 80
		while #out > 80 do
			t_remove(out)
		end
		return { gems = out, truncated = truncated }
	end,
}

-- Spectre Spirit costs observed in game that differ from PoB's bundled monster data (for example after a game patch
-- that PoB's data export has not caught up with). Kept in the bridge folder, applied in memory only, and reported
-- by status so an override is never silent. The bundled data file itself is not modified.
local dkjson = require "dkjson"
local function overridesPath()
	return bridge.dir and (bridge.dir .. "spectre-cost-overrides.json")
end
local function applySpectreCostOverrides()
	bridge.spectreCostOverrides = bridge.spectreCostOverrides or { }
	bridge.spectreCostOriginals = bridge.spectreCostOriginals or { }
	local path = overridesPath()
	local file = path and io.open(path, "rb")
	if file then
		local saved = dkjson.decode(file:read("*a"))
		file:close()
		if type(saved) == "table" then
			for id, cost in pairs(saved) do
				if type(cost) == "number" then
					bridge.spectreCostOverrides[id] = cost
				end
			end
		end
	end
	for id, cost in pairs(bridge.spectreCostOverrides) do
		local monster = data.spectres[id]
		if monster then
			bridge.spectreCostOriginals[id] = bridge.spectreCostOriginals[id] or monster.spectreReservation
			monster.spectreReservation = cost
		end
	end
end
applySpectreCostOverrides()

commands.set_spectre_cost = {
	run = function(b, args)
		local id, monster, err = findMonster(b, args.minion)
		if not id then return err end
		bridge.spectreCostOriginals = bridge.spectreCostOriginals or { }
		bridge.spectreCostOriginals[id] = bridge.spectreCostOriginals[id] or monster.spectreReservation
		local cost = args.cost ~= nil and tonumber(args.cost) or nil
		if args.cost ~= nil and (not cost or cost <= 0) then return fail("cost must be a positive number, or omitted to restore PoB's own value") end
		bridge.spectreCostOverrides[id] = cost
		monster.spectreReservation = cost or bridge.spectreCostOriginals[id]
		local path = overridesPath()
		if path then
			local file = io.open(path, "wb")
			if file then
				file:write(dkjson.encode(bridge.spectreCostOverrides, { indent = true }))
				file:close()
			end
		end
		b.buildFlag = true
		return { id = id, name = monster.name, pobCost = bridge.spectreCostOriginals[id], costInUse = monster.spectreReservation }, function(build, info)
			return { applied = info, stats = summarize(build) }
		end
	end,
}

-- Search the monsters that can be raised as a Spectre or tamed as a Companion
commands.find_minion = {
	run = function(b, args)
		local needle = type(args.match) == "string" and args.match:lower() or ""
		local out = { }
		for id, monster in pairs(b.data.spectres) do
			if monster.name and monster.name:lower():find(needle, 1, true) then
				t_insert(out, { id = id, name = monster.name, spectreReservation = monster.spectreReservation, companionReservation = monster.companionReservation, inLibrary = isValueInArray(b.spectreList, id) and true or false })
			end
		end
		table.sort(out, function(a, b) return a.name == b.name and a.id < b.id or a.name < b.name end)
		local truncated = #out > 60
		while #out > 60 do
			t_remove(out)
		end
		return { minions = out, truncated = truncated }
	end,
}

local function describeModTags(mod)
	local tags = { }
	for _, tag in ipairs(mod) do
		local text = tostring(tag.type)
		for _, key in ipairs({ "var", "stat", "skillName", "skillType", "slotName", "actor" }) do
			if tag[key] ~= nil then
				text = text .. " " .. key .. "=" .. tostring(tag[key])
			end
		end
		if tag.neg then
			text = "not " .. text
		end
		t_insert(tags, text)
	end
	return tags
end

-- Lists the individual modifiers PoB is applying to the selected skill, with where each one comes from.
-- names = { "Damage", "PhysicalDamage", "Speed", ... }; type = "INC", "MORE", "BASE", ... (omit for all types);
-- actor = "player" or "minion".
commands.list_mods = {
	run = function(b, args)
		local env = b.calcsTab.mainEnv
		local actor = args.actor == "minion" and env.minion or env.player
		if not actor then return fail("The selected skill has no minion") end
		if type(args.names) ~= "table" or not args.names[1] then return fail("names must be a list of modifier names, e.g. [\"Damage\", \"Speed\"]") end
		local skill = actor.mainSkill
		local store = skill and skill.skillModList or actor.modDB
		local cfg = skill and skill.skillCfg or nil
		local out = { }
		for _, name in ipairs(args.names) do
			for _, entry in ipairs(store:Tabulate(type(args.type) == "string" and args.type or nil, cfg, tostring(name))) do
				local mod = entry.mod
				t_insert(out, {
					name = mod.name,
					type = mod.type,
					value = type(entry.value) == "number" and entry.value or tostring(entry.value),
					source = mod.source and stripColours(mod.source) or nil,
					conditions = describeModTags(mod),
				})
				if #out >= 300 then break end
			end
		end
		return { skill = skill and skill.activeEffect and skill.activeEffect.grantedEffect.name or nil, mods = out, truncated = #out >= 300 }
	end,
}

for name, edit in pairs(edits) do
	commands[name] = {
		mutates = true,
		run = function(b, args)
			local result = edit(b, args)
			if type(result) == "table" and result.__error then
				return result
			end
			return result, finishWithStats
		end,
	}
end

-- Several edits as one step; nothing is recalculated in between
commands.edit = {
	mutates = true,
	run = function(b, args)
		local applied, err = applyChanges(b, args.changes)
		if not applied then return err end
		return applied, finishWithStats
	end,
}

local undoTabs = { skills = "skillsTab", items = "itemsTab", config = "configTab", tree = "spec" }
for _, direction in ipairs({ "Undo", "Redo" }) do
	commands[direction:lower()] = {
		mutates = true,
		run = function(b, args)
			local tab = b[undoTabs[args.tab] or ""]
			if not tab then return fail("tab must be one of: skills, items, config, tree") end
			tab[direction](tab)
			if args.tab == "items" then
				b.itemsTab:PopulateSlots()
			elseif args.tab == "config" then
				b.configTab:UpdateControls()
				b.configTab:BuildModList()
			end
			b.buildFlag = true
			return { tab = args.tab }, finishWithStats
		end,
	}
end

local viewModes = { IMPORT = true, NOTES = true, CONFIG = true, TREE = true, SKILLS = true, ITEMS = true, CALCS = true, PARTY = true, COMPARE = true }
commands.show_tab = {
	run = function(b, args)
		local mode = tostring(args.tab or ""):upper()
		if not viewModes[mode] then return fail("tab must be one of: import, notes, config, tree, skills, items, calcs, party, compare") end
		b.viewMode = mode
		return { viewMode = mode }
	end,
}

-- Saves to the build's existing file. Only ever run because the user asked for a save.
commands.save = {
	mutates = true,
	run = function(b)
		if not b.dbFileName then
			return fail("This build has never been saved; use Save As in Path of Building first")
		end
		if b:SaveDBFile() then
			return fail("Path of Building could not write the build file")
		end
		return { saved = b.dbFileName }
	end,
}

local function removePreview(b, label)
	local preview = bridge.previews[label]
	if not preview then
		return false
	end
	local index = isValueInArray(b.compareTab.compareEntries, preview.entry)
	if index then
		b.compareTab:RemoveBuild(index)
	end
	bridge.previews[label] = nil
	return true
end

-- Applies changes to a copy of the open build and loads the copy into the Compare tab. The open build is not touched.
commands.preview = {
	run = function(b, args)
		local label = type(args.label) == "string" and args.label ~= "" and args.label or "AI preview"
		if type(args.changes) ~= "table" or not args.changes[1] then
			return fail("changes must be a non-empty list of { command, args }")
		end
		removePreview(b, label)
		local compareTab = b.compareTab
		if not compareTab:ImportBuild(b:SaveDB("AI preview"), label) then
			return fail("Path of Building could not create the comparison copy")
		end
		local entry = compareTab.compareEntries[#compareTab.compareEntries]
		local applied, err = applyChanges(entry, args.changes, true)
		if not applied then
			compareTab:RemoveBuild(#compareTab.compareEntries)
			return err
		end
		entry:Rebuild()
		bridge.previews[label] = { entry = entry, changes = args.changes }
		if args.show ~= false then
			b.viewMode = "COMPARE"
		end
		local base, preview = summarize(b), summarize(entry)
		return { label = label, applied = applied, current = base, preview = preview, delta = diffStats(base, preview) }
	end,
}

commands.clear_preview = {
	run = function(b, args)
		local removed = { }
		if type(args.label) == "string" then
			if removePreview(b, args.label) then t_insert(removed, args.label) end
		else
			local labels = { }
			for label in pairs(bridge.previews) do t_insert(labels, label) end
			for _, label in ipairs(labels) do
				removePreview(b, label)
				t_insert(removed, label)
			end
		end
		return { removed = removed }
	end,
}

-- Replays a preview's changes on the open build, then removes the preview
commands.apply_preview = {
	mutates = true,
	run = function(b, args)
		local label = type(args.label) == "string" and args.label ~= "" and args.label or "AI preview"
		local preview = bridge.previews[label]
		if not preview then return fail("There is no preview named '" .. label .. "'") end
		local applied, err = applyChanges(b, preview.changes)
		if not applied then return err end
		removePreview(b, label)
		return applied, finishWithStats
	end,
}

return commands
