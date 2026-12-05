-- This file was protected using Luraph Obfuscator v14.9 [https://lura.ph/]
-- Synthetic dispatcher used to exercise the native Walk.
local function make(proto)
    local ops = proto[1]
    local function vm(...)
        local pc = 1
        repeat local op = (ops[pc]); if op == 1 then print("v14 probe") return end until false
    end
    return vm
end
make({{1}})()
