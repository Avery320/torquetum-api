# Torquetum API

[繁體中文](README.md) · English

The local HTTP API provides Project pairing, status queries, and Asterism geometry exchange. This repository contains the OpenAPI V0.0 contract, the Geometry Collection JSON Schema, and the Rust and TypeScript code that Torquetum uses to serve the API. External applications connect to a running Torquetum Project over HTTP. [OpenAPI contract](contracts/openapi.yaml) · [Geometry Collection Schema](contracts/geometry-collection.schema.json) · [Nuncius for Grasshopper](https://github.com/Avery320/nuncius)

Convert source geometry to a Geometry Collection and use the pairing grant to send it to an exchange ID in the Project. Torquetum validates and stages the Collection until the receiver presses **Read**. [Geometry format](#geometry)

## API overview

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v0.0/pair` | Exchange a one-use invitation or remembered credential for a Project `accessToken`. |
| `GET` | `/v0.0/project` | Get the Project identity, read and write permissions, exchange readiness, and transfer limits. |
| `PUT` | `/v0.0/asterism/inputs/{id}` | Stage a full geometry tree for the Input to apply when the user presses Read. An accepted write includes the receipt location. |
| `GET` | `/v0.0/requests/{requestId}` | Use the original write grant to check whether the receipt is `pending`, `committed`, or `rejected`. |
| `GET` | `/v0.0/asterism/outputs/{id}` | Get the pending Collection and its ETag. |
| `DELETE` | `/v0.0/asterism/outputs/{id}` | Acknowledge the adopted revision using `If-Match`. |

## Quick start

Run Torquetum Desktop or local Web served by `torquetum-server` on the same computer as the client, and open the Project in Studio. Use a version that supports Torquetum API V0.0. Sending and reading share one pairing grant and can be used independently.

- **To send**, choose an ID. A **Geometry Input** in Asterism can receive it later. [Send geometry](#send-geometry)
- **To read only**, add a **Geometry Output** from **Exchange** and connect the geometry to it. [Read geometry](#read-geometry)

Input and Output IDs can be set independently. They accept ASCII letters, digits, hyphens, and underscores and are case-sensitive and unique within each direction.

The commands below use `curl`, Python 3, and samples from this repository. Run them in the same shell.

```sh
git clone https://github.com/Avery320/torquetum-api.git
cd torquetum-api
```

### Pair the Project

In **Project Settings → External Connections**, select **Copy** next to **Pairing code**. Decode the part after `TORAPI.` from unpadded base64url to UTF-8 JSON, then read `endpoint` and `invite`. Send every request to the `http://127.0.0.1:<port>` in `endpoint`. Each code can be used once. Copy a fresh code if the invitation expires or the grant becomes unavailable. [Pairing code decoder](examples/python/asterism-exchange-smoke.py)

Replace the example URL and `<invite>` with the decoded values, then take the `accessToken` from the successful response. [Pairing request and response sample](fixtures/connection.json)

```sh
tor_endpoint='http://127.0.0.1:44555'
curl --noproxy '*' -sS "$tor_endpoint/v0.0/pair" \
  -H 'Content-Type: application/json' \
  --data '{"credential":"<invite>","clientName":"Geometry example"}'
```

Set `tor_token` to the returned `accessToken` and use it for either direction. Query `GET /v0.0/project` to check `canRead`, `canWrite`, `availabilityReason`, the supported geometry `kinds`, and transfer `limits`. When the reason is `PROJECT_NOT_RUNNING`, open the paired Project in Studio before exchanging geometry.

```sh
tor_token='<accessToken>'
curl --noproxy '*' -sS "$tor_endpoint/v0.0/project" \
  -H "Authorization: Bearer $tor_token"
```

Native clients connect directly with redirects, proxies and cookies disabled. The host checks the peer and `Host` and rejects browser `Origin` on native routes. Pairing works from a draft. Open the same Project in Studio before exchanging geometry. A standalone Project supports reads and writes. A LAN Project supports reads after synchronization. [Full HTTP contract](contracts/openapi.yaml)

### Remember a client

Pairing codes are single-use and expire after five minutes. An `accessToken` is 64 characters and lasts eight hours. Closing the Project ends its current access sessions.

To remember a client, generate a random 32-byte secret and include its SHA-256 lowercase hex digest as `remember` in the first pairing request. Keep the secret, returned `locator`, and `projectId` in local storage scoped to the OS user. The authorization belongs to the original Studio origin and Project.

After reopening the Project in that Studio, read the live instance record in `~/.torquetum/connections/projects/<locator>/`. Each JSON file holds `port`, `instanceId`, and `processId`. Encode the running instance's 16 UUID bytes in standard byte order followed by the original 32 secret bytes as unpadded base64url. Use that value as `credential` on the same `/v0.0/pair` route and check the returned `projectId` and `locator`. **Revoke** in **External Connections** also revokes the ability to reconnect.

## Send geometry

Send a Collection to `source` in a standalone Project. After the write commits, add a **Geometry Input** with that ID and press **Read** to apply it to the graph.

1. **Send mixed geometry.** Use a new UUID for each new write. [Basic collection sample](fixtures/geometry-collection-basic.json)

   ```sh
   tor_request_id=$(python3 -c 'from uuid import uuid4; print(uuid4())')
   curl --noproxy '*' -sS -i -X PUT "$tor_endpoint/v0.0/asterism/inputs/source" \
     -H "Authorization: Bearer $tor_token" \
     -H 'Content-Type: application/json' \
     -H "X-Tor-Request-Id: $tor_request_id" \
     --data-binary @fixtures/geometry-collection-basic.json
   ```

2. **Check the write.** `202 Accepted` means the write was accepted for processing. Query the relative `Location` using the original grant. Wait for `Retry-After` while the receipt is `pending`. A `committed` receipt means the full Collection is pending at `result.id`. Inspect `result.error` for `rejected`.

   ```sh
   tor_receipt='/v0.0/requests/<requestId>'
   curl --noproxy '*' -sS -i "$tor_endpoint$tor_receipt" \
     -H "Authorization: Bearer $tor_token"
   ```

When a write's outcome is unknown, check its receipt using the original grant and UUID. If the receipt does not exist, retry with the same UUID and body bytes. A processing timeout appears as a rejected receipt.

Each direction and ID holds the latest successful delivery. **Read** transfers it to the graph and releases the pending copy. Closing the Project clears pending deliveries. Use **Bake** or **Bake Geometry Tree** to create Station objects.

## Read geometry

Connect Asterism geometry to a **Geometry Output** and set its **ID** to `result`. Press **Send** to publish a snapshot, then read it by Output ID.

```sh
curl --noproxy '*' -sS -i "$tor_endpoint/v0.0/asterism/outputs/result" \
  -H "Authorization: Bearer $tor_token"
```

After validating and adopting the Collection, acknowledge the response's `ETag` with its double quotes. A successful acknowledgement returns `204`. When a newer delivery has replaced this revision, acknowledgement returns `412 STALE_REVISION` and leaves the newer delivery available.

```sh
tor_etag='"received-version"'
curl --noproxy '*' -sS -i -X DELETE "$tor_endpoint/v0.0/asterism/outputs/result" \
  -H "Authorization: Bearer $tor_token" \
  -H "If-Match: $tor_etag"
```

`409 OUTPUT_UNAVAILABLE` means this ID has no pending Collection. Press **Send** again to publish a new delivery under the same ID.

## Verify a round trip

In a standalone test Project, connect the **Geometry Input** with ID `source` to the **Geometry Output** with ID `result`, with the tree modifiers disabled on both ports. Run this Python example and paste a fresh pairing code. At each prompt, press **Read** and then **Send** in Asterism, then press Enter to read the result. The script verifies two manual exchanges using the same IDs, write retries, and release after acknowledgement. [Python example](examples/python/asterism-exchange-smoke.py)

```sh
python3 examples/python/asterism-exchange-smoke.py source result
```

## Geometry

Input writes and Output reads use the same Geometry Collection format. The top-level fields are `schemaVersion: "0.0"`, `units: "m"`, `space: "project"`, and `branches`. Coordinates use the right-handed, Z-up Project world frame. Coordinates and lengths are in metres and must be finite.

Each branch has a `path` and `items`. A path is a nonempty array of integers from 0 to 2,147,483,647, such as `[0, 4]`, and is unique within the Collection. The items can mix geometry types. On readback, branches are sorted by path, and the order of items, `null` slots, and empty branches are preserved. An Input write requires at least one geometry item.

Asterism supports Flatten, Graft and Simplify on Input and Output ports. Geometry Input applies its Output modifiers after Read; Geometry Output applies its Input modifiers before Send. The API transfers the evaluated geometry tree, with paths determined by those settings.

| Geometry | JSON `kind` | Fields and constraints |
| --- | --- | --- |
| Point | `point` | `position` is an XYZ coordinate `[x, y, z]`. |
| Line (Curve) | `line` | `start` and `end` are distinct XYZ coordinates. Optional `domain: [t0, t1]` is strictly increasing and defaults to `[0, 1]`. |
| Polyline (Curve) | `polyline` | `points` contains ordered XYZ coordinates and `closed` is a boolean. Consecutive points must differ. An open polyline needs at least two points, and a closed polyline needs at least three distinct points with the repeated closing point omitted. Optional `domain: [t0, t1]` is strictly increasing and defaults to 0 through the number of segments. Each segment takes an equal share of the domain and is interpolated linearly within that interval. |
| Plane | `plane` | `origin` is an XYZ position, `normal` is the plane normal, and `direction` is the reference X direction. Both vectors must be nonzero and nonparallel. |
| Box | `box` | `plane` contains `origin`, `normal`, and `direction`. Supply a strictly increasing `[min, max]` range for each of `x`, `y`, and `z` along the plane's local axes. |
| Mesh | `triangle-mesh` | `positions` contains at least three XYZ vertices and `triangles` contains at least one face. Each face has three valid zero-based vertex indices and a positive area. |
| Geometry Group | `group` | `members` contains at least one geometry and preserves member order and nested Groups. A Group occupies one branch item and its members use Project coordinates. |
| Surface and BRep | `brep-step` | Set `shapeType` to `face` for a single face, `shell` for a shell, or `solid` for a solid. Supply the complete STEP Part 21 text for one connected shape in `step`. |

Each client adapter maps its source geometry to the representations above. Exact curve conversion preserves shape, closure, and parameterization. Standalone circles, arcs, ellipses, and general NURBS curves, along with SubD, block instances, and point clouds, have no dedicated `kind`. If approximation is acceptable, choose a tolerance in the source application and convert curves to polylines or surfaces to triangle meshes.

- Triangulate quads or polygons in the source before writing the indices. Vertex normals, UVs, colors, and polygon groups are outside the exchange format.
- Multiple disconnected BReps can be separate items in the same Collection. The receiver checks `shapeType` and uses the units declared in the STEP text. Torquetum uses the CAD shape for operations and generates a display mesh. Face and edge indices can differ after import into another kernel.

Group members count toward the Collection's item, vertex, and triangle limits. `GET /v0.0/project` reports the nesting limit as `limits.maxGroupDepth`. Null slots belong to branches.

Use the samples below as a starting point for your own Collection. For Rhino geometry conversion and Grasshopper instructions, see the Nuncius guide. [Basic collection](fixtures/geometry-collection-basic.json) · [Mixed BRep collection](fixtures/geometry-collection.json) · [Nested Group collection](fixtures/geometry-collection-group.json) · [Geometry Collection Schema](contracts/geometry-collection.schema.json) · [Nuncius guide](https://github.com/Avery320/nuncius#readme)

## Structure

```text
contracts/      OpenAPI and Geometry Collection JSON Schema
fixtures/       Sample connection and geometry payloads
examples/       Python end-to-end exchange example
rust/           HTTP host, internal bridge transport and Rust tests
src/            TypeScript bridge, pairing and receipt handling
tests/          TypeScript session tests and shared bridge fixture
```

## Development

Use Node.js 20.19 or later, pnpm 10 and Rust 1.91.1 or later. Run these checks from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
cargo test --manifest-path rust/Cargo.toml --locked
```

The unit tests exercise the host and session with fixtures. Use a running Torquetum Project to verify the full exchange. The first API import comes from Torquetum commit `942ddd33307966e8b6cbe1b2ad8ed5856c454feb`. [Round-trip verification](#verify-a-round-trip)

If you have access to the Torquetum source repository, follow its development setup to initialize the submodule and install dependencies. Then run `pnpm --filter @torquetum/studio build` and `cargo run -p torquetum-server` to start local Web. [Torquetum development setup](https://github.com/Avery320/torquetum#開發環境)

## License

Distributed under the [MIT License](LICENSE).
