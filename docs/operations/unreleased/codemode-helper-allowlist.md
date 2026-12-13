Agent and definition `builtinTools` allowlists now cover `camelrun.decide` and `camelrun.extract`. Both are available by
default in codemode. Any non-null `builtinTools` list must name each helper you want to keep, including on existing agents. The same
setting controls the workflow alias `wf.decide`. Set `builtinTools` to `null` to clear the allowlist.
