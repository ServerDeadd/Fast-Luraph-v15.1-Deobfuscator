"""Compatibility bridge for Rust control-flow analysis."""

from array import array
import ctypes
from functools import lru_cache


@lru_cache(maxsize=3)
def _load(path, symbol):
    try:
        library = ctypes.CDLL(path)
        run = getattr(library, symbol)
    except (OSError, AttributeError):
        return None
    run.argtypes = [ctypes.POINTER(ctypes.c_uint32), ctypes.c_size_t]
    run.restype = ctypes.c_int
    return run


def refine(library, blocks, classes):
    native = _load(library, "luraph_refine_v1")
    if native is None:
        return False

    count = len(blocks)
    ids = {bid: index for index, bid in enumerate(blocks)}
    words = array("I", [count, 0])
    if words.itemsize != ctypes.sizeof(ctypes.c_uint32):
        return False
    words.extend(classes[bid] for bid in ids)
    edges = array("I")
    words.append(0)
    for block in blocks.values():
        edges.extend(ids.get(target, 0xFFFFFFFF) for target in block.succ)
        words.append(len(edges))
    words[1] = len(edges)
    words.extend(edges)
    packed = (ctypes.c_uint32 * len(words)).from_buffer(words)
    if native(packed, len(words)) != 0:
        return False
    for index, bid in enumerate(ids):
        classes[bid] = words[index + 2]
    return True


def dominators(library, nodes, entry, succ, preds):
    native = _load(library, "luraph_dominators_v1")
    if native is None:
        return None
    nodes = list(nodes)
    count = len(nodes)
    ids = {node: i for i, node in enumerate(nodes)}
    words = array("I", [count, ids[entry], 0, 0])
    if words.itemsize != ctypes.sizeof(ctypes.c_uint32):
        return None
    for index, adj in ((2, succ), (3, preds)):
        edges = array("I")
        words.append(0)
        for node in nodes:
            for target in adj(node):
                ordinal = ids.get(target)
                if ordinal is None:
                    if index == 2:
                        return None
                else:
                    edges.append(ordinal)
            words.append(len(edges))
        words[index] = len(edges)
        words.extend(edges)
    tail = len(words)
    words.extend(array("I", [0]) * (2 * count))
    packed = (ctypes.c_uint32 * len(words)).from_buffer(words)
    if native(packed, len(words)) != 0:
        return None
    idom = {}
    index = {}
    for i, node in enumerate(nodes):
        d, rank = words[tail + i], words[tail + count + i]
        if d != 0xFFFFFFFF:
            idom[node] = nodes[d]
        if rank != 0xFFFFFFFF:
            index[node] = rank
    return idom, index


def dataflow(library, successors, generated, killed, forward):
    native = _load(library, "luraph_dataflow_v1")
    if native is None:
        return None
    blocks = list(successors)
    ids = {bid: index for index, bid in enumerate(blocks)}
    registers = {}
    for masks in (generated, killed):
        for mask in masks.values():
            for reg in mask:
                registers.setdefault(reg, len(registers))
    count = len(blocks)
    if not registers:
        return {bid: set() for bid in blocks}
    stride = (len(registers) + 31) // 32
    mask_count = count * stride
    if mask_count > 2_000_000:
        return None
    words = array("I", [count, len(registers), forward, 0, 0])
    if words.itemsize != ctypes.sizeof(ctypes.c_uint32):
        return None
    edges = array("I")
    for bid in blocks:
        edges.extend(ids[sid] for sid in successors[bid] if sid in ids)
        words.append(len(edges))
    words[3] = len(edges)
    words.extend(edges)
    start = len(words)
    words.extend(array("I", [0]) * (3 * mask_count))
    for mode, masks in enumerate((generated, killed)):
        for i, bid in enumerate(blocks):
            offset = start + (mode * count + i) * stride
            for reg in masks[bid]:
                bit = registers[reg]
                words[offset + bit // 32] |= 1 << (bit % 32)
    packed = (ctypes.c_uint32 * len(words)).from_buffer(words)
    if native(packed, len(words)) != 0:
        return None
    names = list(registers)
    start += 2 * mask_count
    result = {}
    for i, bid in enumerate(blocks):
        regs = set()
        for j in range(stride):
            mask = words[start + i * stride + j]
            while mask:
                bit = mask & -mask
                regs.add(names[32 * j + bit.bit_length() - 1])
                mask ^= bit
        result[bid] = regs
    return result
