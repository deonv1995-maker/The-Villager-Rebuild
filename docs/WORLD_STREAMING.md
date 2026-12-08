# World Streaming Architecture

## Purpose

The playable mainland is intentionally larger than the original Foundation island, but world scale must not multiply the mobile render cost. The terrain remains one authoritative mathematical world for gameplay queries while visible presentation is partitioned into render chunks.

## Authoritative world vs render chunks

`ExpandedIslandTerrainSystem` owns world shape, terrain height, playability, slope, sand, shallow-water classification and deterministic satellite-island layout. These queries work anywhere in the world whether a visual chunk is currently rendered or not.

`WorldChunkSystem` owns presentation only. It partitions terrain meshes, shallow-water meshes, tree instancing, grass, ferns and static environment dressing into 72-unit chunks. Each frame it keeps the Ranger's immediate neighborhood available and uses the active camera frustum plus a bounded render distance for the surrounding chunks. Off-screen/distant chunk roots are hidden as a unit. Chunk roots are the single culling authority: renderable descendants have renderer-level frustum culling disabled when they enter a chunk, preventing stale instanced/dynamic child bounds from hiding content inside an otherwise-visible chunk.

This separation is deliberate: collision, harvesting and future NPC navigation must not depend on whether a mesh happens to be on screen. Camera culling controls what is drawn; it is not permission to defer authoritative world queries or physics.

Expensive procedural presentation has a second boundary: **materialization budget**. Natural cave density/collision columns become authoritative as soon as their nearby feature activates, while marching-tetrahedra cave meshes are queued nearest-first and built incrementally. This prevents an off-screen or not-yet-visible procedural region from consuming a full frame simply because its logical feature entered the activation radius.

## Mainland scale and Day-1 compatibility

The mainland uses approximately **2.70x the original Foundation linear coast scale**. The existing Day-1 beach coordinates are preserved by shaping the old southern coast into a deep inlet. This prevents the tutorial spawn/resources/hunt route from becoming an inland location merely because the wider island grows around it.

The larger mainland adds outer regional ridges, valleys, highlands and macro exploration regions without creating a second terrain surface.

## Exploration regions

`ExplorationRegionSystem` evaluates deterministic macro regions defined in `src/data/ExplorationRegionDefinitions.js`. It is a query layer on the authoritative terrain, not another renderer, collision map or independently generated biome surface.

The first macro regions are the northern highlands, western jungle, eastern wilds and southern frontier. Region data may influence broad terrain elevation/ruggedness and the existing terrain-owned ecology fields. The northern highlands are therefore reachable collision-bearing terrain, while the western jungle obtains denser canopy through the same vegetation functions already consumed by forest and ground-cover systems.

Each macro region also exposes future point-of-interest eligibility such as caves, ruins, lookouts and clearings. Those tags are metadata only until a later POI placement pass; they must not be interpreted as permission to spawn unverified content ad hoc.

`terrain.regionAt(x, z)` remains the shared query boundary for systems that need regional identity. Later POI, wildlife and resource work should consume that query instead of duplicating region coordinates.

## Satellite islands

Satellite islands are deterministic procedural data generated from one fixed seed. Their angles, distance from the mainland, footprint dimensions, rotation, edge warp, elevation and connecting shoal parameters vary. The result should read as an irregular archipelago rather than five similarly sized islands at obvious compass points.

The deterministic seed is important: the world must remain stable between reloads and later saves even though the layout looks random.

## Shallow water

Deep water remains one inexpensive ocean plane plus the existing animated shimmer. Shallow water is sampled from the authoritative terrain depth and shoreline classification into chunk-owned translucent meshes. This lets turquoise shallows reach substantially inland across low coastal shelves, coves and sandbars instead of being a narrow decorative ring outside the coast.

The expanded terrain exposes one shared per-chunk terrain tessellation count. Chunked shallow-water geometry uses that same vertex lattice and emits a triangle only when all of its terrain vertices remain below the rendered shallow-water surface by a fixed safety margin. The clearance includes the shallow surface's visual offset above the authoritative waterline; comparing only against the waterline can still let the visible sheet intersect sand. Do not return to centre-sampling a cell and drawing the whole flat cell: on a sloped beach that allows the translucent water surface to cut through dry sand and causes camera-dependent depth flicker/z-fighting. The base water, shallow tint, animated shimmer and reactive ripples also keep explicit render-order separation so transparent layers do not compete for the same ordering bucket.

Shallow-water traversal still uses normal terrain/collision rules. The water visual system does not introduce a second physics surface.

## Ranger water reaction

`WaterVisualSystem` owns a small fixed ripple pool. When the Ranger moves across traversable shallow water, pooled rings expand and fade at the water surface. The pool is bounded and re-used; no unbounded particle objects are created while walking.

Movement speed is not changed in this pass. If wading resistance is added later, it should be a player/actor movement modifier driven by the same `isShallowWaterAt()` world query rather than by render-mesh collision.

## Tree harvesting and occlusion

Forest trees are still generated by the established environment system and keep their stable `forest-tree-N` collision/harvesting IDs. After generation, the large global instanced batches are split by chunk. `WorldChunkSystem` stores the mapping from each stable tree ID to its chunk-local instance handles.

Tree harvesting and camera occlusion use that registry, so chopping/fading still changes the correct visual instance after batching is split. The fallback legacy global-batch path remains available to the focused regression tests.

## Performance rules

- Do not make collision or terrain queries conditional on chunk visibility.
- Do not reintroduce one global instanced grass/tree mesh spanning the full expanded world.
- Keep chunk roots at world origin transforms; instances retain world-space placement matrices.
- Keep deep ocean and distant-horizon silhouettes as a very small fixed number of draw calls rather than unnecessarily subdividing them.
- Prefer bounded pools/budgets for reactive effects.
- Time-slice expensive procedural mesh creation; render culling alone does not remove geometry-generation cost.
- Keep collision/simulation authority independent from whether queued presentation geometry has finished materializing.
- Keep world scatter budgets bounded when mainland area increases; do not scale object counts directly with total land area without mobile profiling.
- New world dressing that can become numerous should register with `WorldChunkSystem` rather than attaching directly to the permanent root.

## Directional rendering investigation (2026-12-08)

PRs #435–437 document device evidence: the Ranger is projected within the frustum, no CPU ray occluder was found, and disappearance persists with distance-only chunk visibility. This rules out chunk-frustum rejection as the sole cause. The remaining GPU/rendering hypothesis is not yet proven. The normal renderer policy remains unchanged. Query-gated `renderDebug=1&renderGpu=compat` disables context MSAA and GPU shadow maps together for a compatibility comparison; `renderGpu=no-aa` and `renderGpu=no-shadows` isolate each variable individually. Both title and gameplay must use the same context-creation option because WebGL context attributes are immutable once the shared canvas creates its first context. The overlay reports actual antialias and depth bits plus the shadow-map state, alongside existing render submission counts. A new page load is needed to change context attributes. No save, terrain, collision, camera or chunk rules are changed. This is a device-test candidate, not a verified root-cause repair.

### Terrain-only draw evidence (2026-12-08)

Paired Android screenshots show the same 17 terrain calls and 11,016 triangles in default and compatibility modes, with zero tree, Ranger, grass, rock or water submissions. MSAA/shadow toggles do not resolve it. The evidence narrows the issue to render-list eligibility or an interrupted draw sequence rather than proving a GPU depth fault. `renderDebug=1` now traces main-camera direct draw attempts, completions, first error and frame exceptions, as well as hierarchy/layer/material-eligible mesh counts before the renderer's frustum check. `renderRecover=1` (only with renderDebug) is an experimental per-draw exception isolation path: it reports the exact failing mesh/material and continues subsequent direct draws when possible. It does not change object visibility, scene geometry, persistent state or the default renderer, and is not a production fix. If the frame completes with no exceptions but eligible meshes are absent from submissions, investigate renderer render-list filtering rather than adding GPU workarounds. Device acceptance remains required.

### Confirmed lava shader failure (2026-12-08)

The Android recovery screenshot reports 493/494 completed draws, one failed direct draw of `deep-cave-lava-natural-cave:central-hub:lava` using `deep-cave-lava-material`, with the exception "Cannot read properties of undefined (reading 'value')". The world becomes visible when that failed draw is isolated. Three.js r180 `WebGLMaterials.refreshFogUniforms` reads `uniforms.fogColor.value` first, then the linear/exponential fog entries. The lava ShaderMaterial enabled fog and included the fog shader chunks but supplied only animation uniforms. It now merges cloned `THREE.UniformsLib.fog` with its existing animation uniforms; the regression invokes the real pinned Three.js fog uploader for both fog types and verifies uniform ownership. No lava geometry, animation, hazard, cave streaming, camera, world or PWA behavior is changed. The diagnostic recovery remains opt-in until the device verifies zero failures in normal rendering; it is not required by the repair.
