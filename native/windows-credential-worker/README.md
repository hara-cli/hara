# Hara Windows credential worker (S1; Host activation gated)

Rust standard library + Windows system libraries only. Compile for x86_64-pc-windows-msvc;
never build a worker on demand on a user's computer. The MSVC CRT is linked statically;
the build records PE imports and rejects an external Visual C++ Redistributable dependency. No general encrypt/decrypt/file-path API.

One length-prefixed binary request per process, bounded before allocation (8,500,000 bytes).
`HVQ1`, operation byte (probe=0/get=1/set=2/setMany=3/remove=4), 16-byte nonce,
32-byte trusted Host-home namespace, u16 entry count, then u16 ASCII-ref byte length/ref,
u32 UTF-16 code-unit length/key bytes (LE). Keys preserve JS UTF-16 exactly, including lone
surrogates. 240-byte refs, 16,384 code units per key, at most 256 same-scope unique entries.
Reply: u32 length, `HVR1`, same nonce, fixed status byte, u16 value count; each value has
presence byte and, if present, u32 code units + key bytes. No stderr diagnostics or secret argv.
Malformed framing exits without printing input. No environment-supplied storage path.

Ciphertext lives under system KnownFolder LocalAppData/Hara/credential-vault/v1/<namespace>.
The worker resolves LocalAppData using the current process token. If a conflicting process
USERPROFILE contains the resolved location, the worker rejects the binding before opening the store.
Core supplies SystemRoot and WINDIR explicitly when present. On Windows, the runtime may also fill
required child variables from Core, including PATH and USERPROFILE. Those values do not select
the vault root. A LocalAppData ancestor that is a junction or another reparse point is unsupported.
Private subtree/files have a protected current-SID-only DACL and owner. Ancestor handles deny
delete sharing; actual file handles reject reparse points and hardlinks and verify the DACL.
The exclusive namespace lock spans reads/writes/readback. Per-ref writes encrypt before creating
any temporary file, flush ciphertext, rename the open handle, and decrypt readback. Multi-file
setMany is not an OS transaction; Host metadata must publish only after the whole batch succeeds.
Unknown writes require readback, never automatic replay. Old refs remain independently readable.
CurrentUser DPAPI only, UI forbidden; authenticated payload and entropy bind service/home/ref.
Buffers are best-effort wiped; this does not promise that JS GC/swap/crash dumps contain no copy.

References: [DPAPI](https://learn.microsoft.com/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata),
[handle rename](https://learn.microsoft.com/windows/win32/api/winbase/ns-winbase-file_rename_info),
[reparse points](https://learn.microsoft.com/windows/win32/fileio/reparse-point-operations).
No production Host switch is part of S1. Real Windows evidence + review precede S2 activation.


## Activation handoff

S1 canaries build the actual npm package and Core standalone, then call this adapter in a compiled
Bun executable with a sibling worker. They do not claim a released Desktop installer or a production
Host vault operation. S2 must make missing Windows worker artifacts a packaging error, feed the
same source-bound Windows artifact into npm's Linux publication job, and include the worker beside
the Desktop sidecar. The worker digest is baked into Bun at compile time; npm carries its generated
protocol/target/digest manifest alongside the fixed binary. No PATH/config/discovery resolution.

The Host factory, permission/generation fences, migration failure preservation, stable RPC errors,
Linux explicit unsupported, descriptor and renderer separation are S2 gates. S1 does not modify the
macOS vault or allow a renderer to pass a helper path. Installed-code integrity is the package/signing
boundary; this does not claim to defend against an attacker who can replace the trusted Host code.

## Conversation diagnostics ACL lease

The packaged worker also accepts a disjoint length-prefixed `HDA1` request with a create
flag and the resolved Workspace Host Home. The only leaf it can open for this protocol
is `.hara/logs/conversations-v1`. It refuses redirects, pins the ancestor handles, and
uses a protected current-token-user DACL on the leaf. Existing managed entries must
have the same owner and an effective DACL with one full-access ACE for that SID.

A five-byte response acknowledges the lease or a missing archive. For a lease the
worker holds the exclusive zero-byte rotation mutex and directory handles until Core
closes stdin. Core runs the common archive transaction during that lease. This
protocol carries no diagnostic contents, ownership key, credential references, or
DPAPI operations.

Run Core from the Desktop user's ordinary account. An elevated Core can create
files owned by the Administrators group. Such files fail the current-user ownership
check and the archive is unavailable in that case.
