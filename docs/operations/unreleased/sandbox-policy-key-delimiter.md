### Sandbox policy key avoids field-delimiter collisions

`sandboxPolicyKey` now encodes the five policy components structurally when any component contains `|`, so a
workspace policy key or network key cannot collide with another combination of environment, size or service keys.
Existing keys for delimiter-free policies are unchanged.

#### Config changes

No new environment variable, secret or binding.
