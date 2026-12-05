import os
import sys


class Job:
    def __init__(self, source_path, args, trace_path, debug):
        self.source_path = source_path
        self.args = args
        self.trace_path = trace_path
        self.debug = debug

    def path(self, suffix):
        return self.trace_path.removesuffix(".luau").removesuffix(".deobf") + suffix

    def write(self, path, text):
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(temp, path)
        if self.debug:
            print("[+] wrote " + path, file=sys.stderr)
