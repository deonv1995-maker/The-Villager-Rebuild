import * as THREE from 'three';
import { RenderDrawDiagnostics, describeRenderObject } from '../rendering/RenderDrawDiagnostics.js';
import { SceneSystem } from '../rendering/SceneSystem.js';
import { TestIslandSystem } from '../world/TestIslandSystem.js';
import { GatherableSystem } from '../world/GatherableSystem.js';
import { DayOneHuntSystem } from '../world/DayOneHuntSystem.js';
import { TreeHarvestSystem } from '../world/TreeHarvestSystem.js';
import { ResourceRenewalSystem } from '../world/ResourceRenewalSystem.js';
import { RockHarvestSystem } from '../world/RockHarvestSystem.js';
import { PhysicalLogSystem } from '../world/PhysicalLogSystem.js';
import { CampfireSystem } from '../world/CampfireSystem.js';
import { DemolitionPreviewSystem } from '../world/DemolitionPreviewSystem.js';
import { FirstPersonDemolitionTargeting } from '../world/DemolitionTargetingRules.js';
import { SpearProjectileSystem } from '../world/SpearProjectileSystem.js';
import { RangerController } from '../player/RangerController.js';
import { RangerToolPresentation } from '../player/RangerToolPresentation.js';
import { InventorySystem } from '../gameplay/InventorySystem.js';
import { PlayerSurvivalSystem } from '../gameplay/PlayerSurvivalSystem.js';
import { CraftingSystem } from '../gameplay/CraftingSystem.js';
import { ToolbeltSystem } from '../gameplay/ToolbeltSystem.js';
import { TOOL_DEFINITIONS, TOOL_ORDER } from '../data/ToolDefinitions.js';

const TOOLBELT_INPUT_ORDER = Object.freeze(['hand', ...TOOL_ORDER]);

const RENDER_DIAGNOSTICS_QUERY = 'renderDebug';
const CHUNK_CULL_QUERY = 'chunkCull';
const CHUNK_CULL_DISTANCE_ONLY = 'distance';

class RenderDiagnostics {
  constructor(game) {
    this.game = game;
    this.elapsed = 0;
    this.forward = new THREE.Vector3();
    this.playerProbeTarget = new THREE.Vector3();
    this.playerProbeDirection = new THREE.Vector3();
    this.playerProjected = new THREE.Vector3();
    this.raycaster = new THREE.Raycaster();
    this.raycaster.near = 0.01;
    this.raycaster.far = 80;
    this.instrumentedMeshes = new WeakSet();
    this.renderSubmittedMeshes = new Map();
    this.lastRenderSubmissions = Object.freeze({});
    this.lastRenderInfo = Object.freeze({ calls: 0, triangles: 0 });
    this.contextInfo = null;
    this.drawDiagnostics = null;
    this.lastDrawTrace = null;
    this.lastSubmittedObject = 'none';
    this.lastFrameSubmittedObject = 'none';
    this.candidateMeshes = new Map();
    this.lastCandidates = Object.freeze({});

    const params = new URLSearchParams(globalThis.location?.search ?? '');
    this.enabled = params.get(RENDER_DIAGNOSTICS_QUERY) === '1';
    this.recoverDraws = this.enabled && params.get('renderRecover') === '1';
    this.element = null;
    if (!this.enabled || typeof document === 'undefined') return;

    this.element = document.createElement('pre');
    this.element.id = 'render-diagnostics';
    Object.assign(this.element.style, {
      position: 'fixed',
      right: '10px',
      top: '108px',
      zIndex: '99999',
      margin: '0',
      padding: '8px 10px',
      maxWidth: '44vw',
      border: '1px solid rgba(160, 255, 180, 0.7)',
      borderRadius: '8px',
      background: 'rgba(0, 12, 8, 0.82)',
      color: '#baffc8',
      font: '10px/1.25 monospace',
      whiteSpace: 'pre-wrap',
      pointerEvents: 'none',
      textShadow: '0 1px 1px #000'
    });
    this.element.textContent = 'RENDER DEBUG · waiting for world state';
    document.body.appendChild(this.element);
    globalThis.__renderDiagnostics = this;
  }

  update(dt) {
    if (!this.enabled || !this.element) return;
    this.elapsed += Math.max(0, Number(dt) || 0);
    if (this.elapsed < 0.2) return;
    this.elapsed = 0;

    const game = this.game;
    const camera = game.sceneSystem?.camera;
    const island = game.island;
    const player = game.playerPosition;
    if (!camera || !island || !player) return;
    const renderer = game.sceneSystem.renderer;
    if (!this.contextInfo) {
      const gl = renderer.getContext();
      const attrs = gl.getContextAttributes();
      this.contextInfo = { aa: attrs?.antialias, depth: gl.getParameter(gl.DEPTH_BITS) };
    }

    const terrainHeight = (x, z) => {
      const value = island.heightAt?.(x, z);
      return Number.isFinite(value) ? value : null;
    };
    const playerTerrainY = terrainHeight(player.x, player.z);
    const cameraTerrainY = terrainHeight(camera.position.x, camera.position.z);
    const renderedPlayerTerrainY = island.renderedSurfaceHeightAt?.(player.x, player.z);
    const renderedCameraTerrainY = island.renderedSurfaceHeightAt?.(
      camera.position.x,
      camera.position.z
    );
    const playerClearance = playerTerrainY === null ? null : player.y - playerTerrainY;
    const renderedPlayerClearance = Number.isFinite(renderedPlayerTerrainY)
      ? player.y - renderedPlayerTerrainY
      : null;
    const cameraClearance = cameraTerrainY === null ? null : camera.position.y - cameraTerrainY;
    const renderedCameraClearance = Number.isFinite(renderedCameraTerrainY)
      ? camera.position.y - renderedCameraTerrainY
      : null;
    const chunks = island.chunks?.getStats?.() ?? {};
    const cave = island.explorationPois?.getDebugState?.() ?? {};
    const depth = island.explorationPois?.getUndergroundDepth?.(player) ?? 0;
    const fogDensity = Number(game.sceneSystem?.scene?.fog?.density);
    const playerSurfaceOpen = island.explorationPois?.isSurfaceOpenAt?.(player.x, player.z) ?? false;
    const cameraSurfaceOpen = island.explorationPois?.isSurfaceOpenAt?.(
      camera.position.x,
      camera.position.z
    ) ?? false;

    camera.getWorldDirection(this.forward);
    const { terrainHit, tunnelHit } = this.#centerRayHits(camera);
    const centerDepthHit = this.#firstDepthHit(
      camera.position,
      this.forward,
      80
    );
    const playerProbe = this.#playerProbe(camera, player);
    const playerRender = this.#playerRenderState(camera, player);
    const cameraTree = this.#cameraTreeState(camera, player);
    const playerChunkKey = island.chunks?.keyForPosition?.(player.x, player.z) ?? '?';

    const fixed = value => Number.isFinite(value) ? value.toFixed(2) : 'n/a';
    const hitLabel = hit => hit
      ? `${hit.object.name || '(unnamed)'}${Number.isInteger(hit.instanceId) ? `#${hit.instanceId}` : ''} @ ${hit.distance.toFixed(2)}m`
      : 'none';

    this.element.textContent = [
      'RENDER DEBUG · screenshot bad + good angle',
      `mode ${game.player?.isFirstPerson?.() ? '1P' : '3P'}  Pvis R${Number(playerRender.rootVisible)} M${Number(playerRender.modelVisible)} mesh ${playerRender.visibleMeshes}/${playerRender.meshes} fc ${playerRender.frustumCulledMeshes}`,
      `P ${fixed(player.x)}, ${fixed(player.y)}, ${fixed(player.z)}  terrainΔ ${fixed(playerClearance)}  renderΔ ${fixed(renderedPlayerClearance)}`,
      `C ${fixed(camera.position.x)}, ${fixed(camera.position.y)}, ${fixed(camera.position.z)}  terrainΔ ${fixed(cameraClearance)}  renderΔ ${fixed(renderedCameraClearance)}`,
      `F ${fixed(this.forward.x)}, ${fixed(this.forward.y)}, ${fixed(this.forward.z)}  Pndc ${fixed(playerRender.ndcX)},${fixed(playerRender.ndcY)} in ${Number(playerRender.inFrustum)}`,
      `chunks ${chunks.visible ?? '?'} / ${chunks.total ?? '?'}  cull ${chunks.culling ?? '?'}  Pchunk ${playerChunkKey}`,
      `treeCam ${cameraTree.label} d/r ${fixed(cameraTree.distance)}/${fixed(cameraTree.canopyRadius)} in ${Number(cameraTree.inside)} Pdist ${fixed(cameraTree.playerDistance)}`,
      `LOS→Ranger ${hitLabel(playerProbe.hit)} / ${fixed(playerProbe.distance)}m`,
      `ray depth ${hitLabel(centerDepthHit)}`,
      this.#renderSubmissionLine(),
      `eligible T${this.lastCandidates.T ?? 0} Tr${this.lastCandidates.Tr ?? 0} G${this.lastCandidates.G ?? 0} R${this.lastCandidates.R ?? 0} Res${this.lastCandidates.Res ?? 0} P${this.lastCandidates.P ?? 0} W${this.lastCandidates.W ?? 0} · ${island.assetMode}`,
      ...this.#drawTraceLines(),
      `GPU ${game.sceneSystem.gpuProfile.mode} AA ${this.contextInfo.aa === undefined ? '?' : Number(this.contextInfo.aa)} depth ${this.contextInfo.depth} shadow ${Number(renderer.shadowMap.enabled)}`,
      `gpu calls ${this.lastRenderInfo.calls ?? 0}  tris ${this.lastRenderInfo.triangles ?? 0}`,
      `cave A/B/P ${cave.activeChunkCount ?? 0}/${cave.builtNaturalChunkCount ?? 0}/${cave.pendingNaturalChunkRebuildCount ?? 0}  openings ${cave.surfaceOpeningCount ?? 0}/${cave.publishedNaturalEntranceCount ?? 0}`,
      `depth ${fixed(depth)}  fog ${fixed(fogDensity)}  open P/C ${Number(playerSurfaceOpen)}/${Number(cameraSurfaceOpen)}`,
      `ray T ${hitLabel(terrainHit)}  U ${hitLabel(tunnelHit)}`
    ].join('\n');
  }

  beforeRender() {
    if (!this.enabled) return;
    const scene = this.game.sceneSystem?.scene;
    if (!scene) return;

    const { renderer, camera } = this.game.sceneSystem;
    this.drawDiagnostics ??= new RenderDrawDiagnostics(renderer, camera, { recover: this.recoverDraws });
    this.drawDiagnostics.beginFrame();
    this.renderSubmittedMeshes = new Map();
    this.candidateMeshes = new Map();
    this.lastSubmittedObject = 'none';
    scene.traverse(object => {
      if (!(object?.isMesh || object?.isLine || object?.isPoints || object?.isSprite)) return;
      // Count hierarchy/layer/material visibility before Three.js's own frustum test.
      if (this.#isWorldVisible(object) && object.layers.test(camera.layers)) {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        const category = this.#renderCategory(object);
        if (category && materials.some(material => material && material.visible !== false)) {
          this.candidateMeshes.set(category, (this.candidateMeshes.get(category) ?? 0) + 1);
        }
      }
      if (this.instrumentedMeshes.has(object)) return;
      const previous = object.onBeforeRender;
      object.onBeforeRender = (...args) => {
        this.lastSubmittedObject = describeRenderObject(object, args[4]);
        this.#recordRenderSubmission(object);
        previous?.apply(object, args);
      };
      this.instrumentedMeshes.add(object);
    });
  }

  afterRender(frameError = null) {
    if (!this.enabled) return;
    this.lastDrawTrace = this.drawDiagnostics?.snapshot(frameError) ?? null;
    this.lastFrameSubmittedObject = this.lastSubmittedObject;
    this.lastCandidates = Object.freeze(Object.fromEntries(this.candidateMeshes));
    const snapshot = {};
    for (const [category, objects] of this.renderSubmittedMeshes) {
      snapshot[category] = objects.size;
    }
    this.lastRenderSubmissions = Object.freeze(snapshot);

    const info = this.game.sceneSystem?.renderer?.info?.render;
    this.lastRenderInfo = Object.freeze({
      calls: Number(info?.calls) || 0,
      triangles: Number(info?.triangles) || 0
    });
  }

  #drawTraceLines() {
    const trace = this.lastDrawTrace;
    if (!trace) return ['draw trace pending'];
    const status = trace.frameError ? 'ABORT' : trace.failed ? 'PARTIAL' : 'OK';
    return [
      `render ${status} ${trace.completed}/${trace.attempted} failed ${trace.failed} recover ${Number(this.recoverDraws)}`,
      `last draw ${trace.lastAttempt}`,
      ...(trace.firstFailure ? [`DRAW ERR ${trace.firstFailure}`] : []),
      ...(trace.frameError ? [`FRAME ERR ${trace.frameError} · hook ${this.lastFrameSubmittedObject}`] : [])
    ];
  }

  #recordRenderSubmission(object) {
    const category = this.#renderCategory(object);
    if (!category) return;
    const bucket = this.renderSubmittedMeshes.get(category) ?? new Set();
    bucket.add(object);
    this.renderSubmittedMeshes.set(category, bucket);
  }

  #renderCategory(object) {
    let current = object;
    while (current) {
      const name = String(current.name ?? '').toLowerCase();
      if (name.startsWith('terrain-chunk-') || name === 'continuous-regional-terrain') return 'T';
      if (name.startsWith('forest-tree-')) return 'Tr';
      if (name.includes('interactive-grass')) return 'G';
      if (name.includes('interactive-fern')) return 'F';
      if (
        name.includes('ground-cover')
        || name.includes('jungle-floor')
        || name.includes('ambient-')
      ) return 'D';
      if (
        name.startsWith('forest-rock-')
        || name.includes('coastal-rock')
      ) return 'R';
      if (
        name === 'world-gatherables'
        || name.startsWith('gatherable-')
        || name.includes('grass-patch')
      ) return 'Res';
      if (
        name.includes('hero-m')
        || name.includes('ranger-player')
        || name.includes('player-presentation')
      ) return 'P';
      if (name.includes('water')) return 'W';
      current = current.parent;
    }
    return null;
  }

  #renderSubmissionLine() {
    const value = key => this.lastRenderSubmissions[key] ?? 0;
    return `draw T${value('T')} Tr${value('Tr')} G${value('G')} F${value('F')} D${value('D')} R${value('R')} Res${value('Res')} P${value('P')} W${value('W')}`;
  }

  #playerProbe(camera, player) {
    this.playerProbeTarget.set(player.x, player.y + 1.35, player.z);
    this.playerProbeDirection.copy(this.playerProbeTarget).sub(camera.position);
    const distance = this.playerProbeDirection.length();
    if (distance <= 0.001) return { hit: null, distance: 0 };
    this.playerProbeDirection.multiplyScalar(1 / distance);
    return {
      hit: this.#firstDepthHit(
        camera.position,
        this.playerProbeDirection,
        Math.max(0.01, distance - 0.08),
        this.game.player?.root ?? null
      ),
      distance
    };
  }

  #playerRenderState(camera, player) {
    const root = this.game.player?.root ?? null;
    const model = this.game.player?.model ?? null;
    let meshes = 0;
    let visibleMeshes = 0;
    let frustumCulledMeshes = 0;

    root?.traverse?.(object => {
      if (!object?.isMesh) return;
      meshes += 1;
      if (this.#isWorldVisible(object)) visibleMeshes += 1;
      if (object.frustumCulled !== false) frustumCulledMeshes += 1;
    });

    this.playerProjected.set(player.x, player.y + 1.35, player.z).project(camera);
    const inFrustum = (
      this.playerProjected.z >= -1 &&
      this.playerProjected.z <= 1 &&
      Math.abs(this.playerProjected.x) <= 1 &&
      Math.abs(this.playerProjected.y) <= 1
    );

    return {
      rootVisible: root ? this.#isWorldVisible(root) : false,
      modelVisible: model ? this.#isWorldVisible(model) : false,
      meshes,
      visibleMeshes,
      frustumCulledMeshes,
      ndcX: this.playerProjected.x,
      ndcY: this.playerProjected.y,
      inFrustum
    };
  }

  #cameraTreeState(camera, player) {
    const trees = this.game.island?.collision?.getObstaclesByType?.('tree') ?? [];
    let nearest = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const tree of trees) {
      const distance = Math.hypot(
        tree.x - camera.position.x,
        tree.z - camera.position.z
      );
      if (distance >= nearestDistance) continue;
      nearest = tree;
      nearestDistance = distance;
    }
    if (!nearest) {
      return {
        label: 'none',
        distance: null,
        canopyRadius: null,
        inside: false,
        playerDistance: null
      };
    }

    const inferredScale = Math.max(
      0.9,
      (Number(nearest.radius) - 0.34) / 0.15
    );
    const canopyRadius = Math.max(2.35, inferredScale * 1.85);
    const playerDistance = Math.hypot(
      nearest.x - player.x,
      nearest.z - player.z
    );
    return {
      label: nearest.label ?? 'tree',
      distance: nearestDistance,
      canopyRadius,
      inside: nearestDistance < canopyRadius,
      playerDistance
    };
  }

  #firstDepthHit(origin, direction, far, excludeRoot = null) {
    const candidates = [];
    this.game.sceneSystem?.scene?.traverse?.(object => {
      if (!object?.isMesh || !this.#isWorldVisible(object)) return;
      if (excludeRoot && this.#isDescendantOf(object, excludeRoot)) return;
      if (!this.#materialCanWriteDepth(object.material)) return;
      if (this.#skipDepthProbeObject(object)) return;
      candidates.push(object);
    });
    if (!candidates.length) return null;

    this.raycaster.near = 0.01;
    this.raycaster.far = Math.max(0.01, far);
    this.raycaster.set(origin, direction);
    return this.raycaster.intersectObjects(candidates, false)[0] ?? null;
  }

  #materialCanWriteDepth(material) {
    const materials = Array.isArray(material) ? material : [material];
    return materials.some(item => (
      item &&
      item.visible !== false &&
      item.depthTest !== false &&
      item.depthWrite !== false &&
      (!item.transparent || Number(item.opacity) > 0.01)
    ));
  }

  #skipDepthProbeObject(object) {
    const name = String(object.name ?? '').toLowerCase();
    return [
      'interactive-grass',
      'interactive-fern',
      'ground-cover',
      'jungle-floor',
      'ambient-world-detail',
      'water-reactive-ripple',
      'ranger-contact-shadow',
      'indicator',
      'preview'
    ].some(part => name.includes(part));
  }

  #isDescendantOf(object, root) {
    let current = object;
    while (current) {
      if (current === root) return true;
      current = current.parent;
    }
    return false;
  }

  #centerRayHits(camera) {
    this.raycaster.set(camera.position, this.forward);
    const terrainMeshes = [];
    const tunnelMeshes = [];
    this.game.island?.group?.traverse?.(object => {
      if (!object?.isMesh || !this.#isWorldVisible(object)) return;
      if (object.name?.startsWith('terrain-chunk-')) terrainMeshes.push(object);
      else if (object.name?.startsWith('tunnel-volume-')) tunnelMeshes.push(object);
    });
    const terrainHit = terrainMeshes.length
      ? this.raycaster.intersectObjects(terrainMeshes, false)[0] ?? null
      : null;
    const tunnelHit = tunnelMeshes.length
      ? this.raycaster.intersectObjects(tunnelMeshes, false)[0] ?? null
      : null;
    return { terrainHit, tunnelHit };
  }

  #isWorldVisible(object) {
    let current = object;
    while (current) {
      if (current.visible === false) return false;
      current = current.parent;
    }
    return true;
  }
}

export class GameApp {
  constructor({ canvas, setStatus }) {
    this.canvas = canvas;
    this.setStatus = setStatus;
    this.clock = new THREE.Clock();
    this.running = false;
    this.pauseReasons = new Set();
    this.pauseListeners = new Set();
    this.playerPosition = new THREE.Vector3();
    this.playerFacing = new THREE.Vector3();
    this.constructionAim = {
      origin: new THREE.Vector3(),
      direction: new THREE.Vector3()
    };
    this.firstPersonDemolitionTargeting = new FirstPersonDemolitionTargeting();
    this.currentHuntTarget = null;
    this.currentInteractionTarget = null;
    this.lavaContactActive = false;
    this.renderDiagnostics = new RenderDiagnostics(this);
  }

  async start() {
    this.sceneSystem = new SceneSystem(this.canvas);
    this.setStatus('FOUNDATION 0.3.8 · LOADING ISLAND');

    this.island = new TestIslandSystem(this.sceneSystem.scene);
    const params = new URLSearchParams(globalThis.location?.search ?? '');
    if (params.get(CHUNK_CULL_QUERY) === CHUNK_CULL_DISTANCE_ONLY) {
      this.island.chunks?.setFrustumCullingEnabled?.(false);
    }
    await this.island.load();

    this.setStatus('FOUNDATION 0.3.8 · LOADING RANGER');
    this.player = new RangerController({
      scene: this.sceneSystem.scene,
      camera: this.sceneSystem.camera,
      terrain: this.island,
      collision: this.island.collision
    });
    await this.player.load();

    this.inventory = new InventorySystem();
    this.survival = new PlayerSurvivalSystem();
    this.crafting = new CraftingSystem({ inventory: this.inventory });
    this.toolbelt = new ToolbeltSystem({ inventory: this.inventory, crafting: this.crafting });
    this.gatherables = new GatherableSystem({
      scene: this.sceneSystem.scene,
      terrain: this.island
    });
    this.hunt = new DayOneHuntSystem({
      scene: this.sceneSystem.scene,
      terrain: this.island
    });
    await this.hunt.load();
    this.treeHarvest = new TreeHarvestSystem({
      group: this.island.group,
      terrain: this.island,
      collision: this.island.collision,
      gatherables: this.gatherables,
      treeRenderRegistry: this.island.chunks
    });
    this.resourceRenewal = new ResourceRenewalSystem({
      gatherables: this.gatherables,
      treeHarvest: this.treeHarvest
    });
    this.rockHarvest = new RockHarvestSystem({
      group: this.island.group,
      terrain: this.island,
      collision: this.island.collision,
      gatherables: this.gatherables
    });
    this.campfire = new CampfireSystem({
      group: this.island.group,
      terrain: this.island,
      collision: this.island.collision,
      inventory: this.inventory
    });
    this.physicalLogs = new PhysicalLogSystem({
      group: this.island.group,
      player: this.player,
      terrain: this.island,
      collision: this.island.collision,
      gatherables: this.gatherables
    });
    this.demolitionPreview = new DemolitionPreviewSystem({ group: this.island.group });
    this.spearProjectiles = new SpearProjectileSystem({ scene: this.sceneSystem.scene });
    this.toolPresentation = new RangerToolPresentation({ player: this.player });
    this.#bindGameplayInput();

    this.running = true;
    this.#frame();

    import('../ui/MobileHud.js')
      .then(({ MobileHud }) => {
        this.hud = new MobileHud({
          player: this.player,
          canvas: this.canvas,
          onInteract: () => this.#tryInteract(),
          onCampfire: () => this.#tryBuildCampfire(),
          onAttack: () => this.#tryAttack(),
          onToolSelect: toolId => this.#trySelectTool(toolId),
          onBuildOption: mode => this.#tryLogBuildOption(mode),
          onInventoryItemSelect: itemId => this.#tryUseInventoryItem(itemId),
          onInventoryVisibilityChange: open => this.setPaused(open, 'inventory-menu')
        });
        this.player.getPosition(this.playerPosition);
        this.player.getFacingDirection(this.playerFacing);
        this.#refreshTargets(0);
        this.#syncProgress();
      })
      .catch(error => console.error('[OPTIONAL HUD]', error));
  }

  setPaused(paused, reason = 'external') {
    const key = String(reason || 'external');
    const wasPaused = this.isPaused();
    if (paused) this.pauseReasons.add(key);
    else this.pauseReasons.delete(key);
    const isPaused = this.isPaused();

    if (isPaused) {
      this.player?.setMove?.(0, 0);
      this.player?.setSprint?.(false);
      this.player?.endCameraLook?.();
    }
    this.clock.getDelta();

    if (isPaused !== wasPaused) {
      for (const listener of this.pauseListeners) listener(isPaused);
    }
    return isPaused;
  }

  isPaused() {
    return this.pauseReasons.size > 0;
  }

  onPauseChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this.pauseListeners.add(listener);
    listener(this.isPaused());
    return () => this.pauseListeners.delete(listener);
  }

  #frame = () => {
    if (!this.running) return;
    const dt = Math.min(this.clock.getDelta(), 1 / 20);

    try {
      if (this.isPaused()) return;

      this.player?.update(dt);
      // Finalize any owner-scoped story framing before camera-dependent world
      // visibility is evaluated. SceneSystem.render() no longer changes the view
      // direction after chunk streaming has already culled the world.
      this.sceneSystem?.prepareCamera?.();
      this.toolPresentation?.update(dt);
      this.demolitionPreview?.update(dt);
      this.campfire?.update(dt);
      this.foodRuntime?.update(dt);

      const survivalEvent = this.survival?.advanceWorldMinutes?.(
        dt * (this.worldTime?.gameMinutesPerRealSecond ?? 1)
      );
      if (survivalEvent?.changed) this.#syncSurvivalHud();
      if (this.survival?.isDefeated?.()) {
        this.#recoverPlayerFromDefeat(survivalEvent?.source ?? 'starvation');
      }

      const projectileEvent = this.spearProjectiles?.update(dt);
      if (projectileEvent) {
        this.#syncEquippedToolPresentation();
        if (projectileEvent.hit && projectileEvent.result) this.#handleCombatResult(projectileEvent.result);
      }

      if (this.player) {
        this.player.getPosition(this.playerPosition);
        this.player.getFacingDirection(this.playerFacing);
        if (this.campfire?.isPreviewing()) {
          this.campfire.updatePreview(this.playerPosition, this.playerFacing);
        }
        if (this.physicalLogs?.isCarrying()) {
          this.physicalLogs.update(
            this.playerPosition,
            this.playerFacing,
            this.#currentConstructionAim()
          );
        }
        this.island?.update(dt, this.playerPosition, this.sceneSystem.camera);
        this.renderDiagnostics?.update(dt);
        this.#updateEnvironmentalHazards(dt);
        if (this.gatherables && this.hunt) this.#refreshTargets(dt);
      }
    } finally {
      this.renderDiagnostics?.beforeRender?.();
      let renderError = null;
      try {
        this.sceneSystem.render();
      } catch (error) {
        renderError = error;
        throw error;
      } finally {
        this.renderDiagnostics?.afterRender?.(renderError);
        requestAnimationFrame(this.#frame);
      }
    }
  };

  #currentConstructionAim() {
    if (!this.player?.isFirstPerson?.() || !this.sceneSystem?.camera) return null;
    this.constructionAim.origin.copy(this.sceneSystem.camera.position);
    this.sceneSystem.camera.getWorldDirection(this.constructionAim.direction);
    return this.constructionAim;
  }

  #updateEnvironmentalHazards(dt) {
    const contact =
      this.island?.explorationPois?.getLavaContact?.(this.playerPosition) ?? null;
    if (!contact) {
      this.lavaContactActive = false;
      return;
    }

    const damagePerSecond = Math.max(
      0,
      Number(this.survival?.definition?.lavaDamagePerSecond) || 0
    );
    const result = this.survival?.applyDamage?.(
      damagePerSecond * Math.max(0, Number(dt) || 0),
      { source: 'lava' }
    );
    if (result?.changed) this.#syncSurvivalHud();

    if (!this.lavaContactActive) {
      this.lavaContactActive = true;
      this.setStatus('LAVA · TAKING DAMAGE');
      this.hud?.setObjective('Move off the lava immediately');
    }

    if (result?.defeated) {
      this.lavaContactActive = false;
      this.#recoverPlayerFromDefeat('lava');
    }
  }

  #refreshTargets(dt = 0) {
    this.resourceRenewal?.update(dt, this.playerPosition);
    const toolId = this.toolbelt?.getEquippedToolId() ?? null;
    const carryingLog = this.physicalLogs?.isCarrying() ?? false;
    const spearBusy = (this.spearProjectiles?.isActive() ?? false) || (this.player?.isSpearThrowing() ?? false);

    let armed = false;
    let attackRange = 0;
    if (!carryingLog && !spearBusy && toolId === 'spear') {
      armed = true;
      attackRange = TOOL_DEFINITIONS.spear.lockRange;
    } else if (!carryingLog && toolId === 'sword') {
      armed = true;
      attackRange = TOOL_DEFINITIONS.sword.range;
    }
    this.currentHuntTarget = this.hunt?.update(dt, this.playerPosition, armed, attackRange) ?? null;
    const wildlifeAttack = this.hunt?.consumePlayerAttack?.();
    if (wildlifeAttack) this.#handleWildlifeAttack(wildlifeAttack);

    if (carryingLog) {
      this.demolitionPreview?.clear();
      this.treeHarvest?.update(this.playerPosition, false);
      this.rockHarvest?.update(this.playerPosition, false);
      this.gatherables?.update(this.playerPosition, () => false);
      const buildState = this.physicalLogs.getBuildState();
      this.currentInteractionTarget = {
        type: 'carried-log-build',
        label: buildState.label,
        icon: 'hand',
        actionLabel: buildState.previewValid
          ? `Place ${buildState.label}`
          : `Cannot place ${buildState.label} here`
      };
      this.hud?.setInteractionTarget(this.currentInteractionTarget);
      this.hud?.setLogBuildMode(true, buildState);
      this.hud?.setAttackTarget(null, toolId);
      return;
    }

    const panelHammerOwned = toolId === 'hammer'
      && (this.panelConstructionRuntime?.ownsHammerInteraction?.() ?? false);
    const carcassTarget = this.hunt?.getHarvestTarget(this.playerPosition) ?? null;
    const treeTarget = this.treeHarvest?.update(this.playerPosition, toolId === 'axe') ?? null;
    // Target acquisition follows the equipped Pickaxe, not the animation busy
    // window. The interaction handler still rejects a second swing while the
    // current swing is active, but keeping the target published prevents MINE
    // from blinking out after every successful cut on mobile.
    const pickaxeEquipped = toolId === 'pickaxe';
    const pickaxeSurfaceMode = pickaxeEquipped
      && (this.pickaxeTerrainRuntime?.ownsSurfaceInteraction?.() ?? false);
    // Preserve the established overworld rock interaction in DIG mode. Surface
    // terraforming modes own the Pickaxe action instead, so a rock or generic
    // tunneling target cannot fire underneath Raise/Lower/Smoothen/Level.
    const rockTarget = this.rockHarvest?.update(
      this.playerPosition,
      pickaxeEquipped && !pickaxeSurfaceMode
    ) ?? null;
    const miningAim = pickaxeEquipped && !pickaxeSurfaceMode && !rockTarget
      ? this.#currentConstructionAim()
      : null;
    const groundMineTarget = miningAim
      ? this.island?.explorationPois?.getMineTarget?.({
        aim: miningAim,
        playerPosition: this.playerPosition
      }) ?? null
      : null;
    const panelDemolitionTarget = panelHammerOwned
      ? this.panelConstructionRuntime?.getHammerInteractionTarget?.() ?? null
      : null;
    const demolitionAim = toolId === 'hammer' && !panelHammerOwned
      ? this.#currentConstructionAim()
      : null;
    const legacyDemolitionTarget = toolId === 'hammer' && !panelHammerOwned
      ? demolitionAim
        ? this.firstPersonDemolitionTargeting.select({
          physicalLogs: this.physicalLogs,
          campfire: this.campfire,
          playerPosition: this.playerPosition,
          aim: demolitionAim
        })
        : this.physicalLogs?.getDemolitionTarget(this.playerPosition)
          ?? this.campfire?.getDemolitionTarget(this.playerPosition)
          ?? null
      : null;
    const undergroundTarget = panelHammerOwned
      ? null
      : this.island?.explorationPois?.getInteractionTarget?.(this.playerPosition) ?? null;
    if (undergroundTarget?.type === 'underground-collectible') {
      undergroundTarget.available = this.inventory?.canAdd?.(
        undergroundTarget.resourceId,
        undergroundTarget.quantity
      ) ?? true;
    } else if (undergroundTarget?.type === 'underground-ore-node') {
      undergroundTarget.available = pickaxeEquipped;
    }
    const resourceTarget = panelHammerOwned
      ? (this.gatherables?.update(this.playerPosition, () => false), null)
      : this.gatherables?.update(this.playerPosition) ?? null;

    this.currentInteractionTarget = panelHammerOwned
      ? panelDemolitionTarget
      : carcassTarget
        ?? undergroundTarget
        ?? treeTarget
        ?? rockTarget
        ?? groundMineTarget
        ?? legacyDemolitionTarget
        ?? resourceTarget;

    const highlightedDemolition = panelHammerOwned
      ? panelDemolitionTarget
      : this.currentInteractionTarget === legacyDemolitionTarget
        ? legacyDemolitionTarget
        : null;
    this.demolitionPreview?.setTarget(
      highlightedDemolition?.root ?? null,
      highlightedDemolition
        ? `${highlightedDemolition.type}:${highlightedDemolition.id}`
        : null
    );

    this.hud?.setInteractionTarget(this.currentInteractionTarget);
    this.hud?.setAttackTarget(this.currentHuntTarget, toolId);
  }

  #tryInteract() {
    if (!this.player || !this.inventory) return;
    this.player.getPosition(this.playerPosition);
    this.player.getFacingDirection(this.playerFacing);
    const constructionAim = this.#currentConstructionAim();

    if (this.physicalLogs?.isCarrying()) {
      this.physicalLogs.update(this.playerPosition, this.playerFacing, constructionAim);
      const buildState = this.physicalLogs.getBuildState();
      if (!buildState.previewValid) {
        this.setStatus(`${buildState.label.toUpperCase()} · CANNOT PLACE HERE`);
        this.hud?.setObjective('Red preview is blocked · move or change build mode');
        return;
      }
      const built = this.physicalLogs.build(
        null,
        this.playerPosition,
        this.playerFacing,
        constructionAim
      );
      if (!built) {
        this.setStatus('LOG · PLACEMENT CHANGED · TRY AGAIN');
        return;
      }
      this.#syncEquippedToolPresentation();
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus(`${built.label.toUpperCase()} ${built.snapped ? 'SNAPPED' : 'PLACED'}`);
      return;
    }

    // Preserve the tunneling target that was actually shown on the HUD. Re-running
    // targeting on the tap frame can shift the density-field boundary after tiny
    // camera motion, making a visible MINE button appear to do nothing.
    const displayedGroundTarget = this.currentInteractionTarget?.type === 'mineable-ground'
      ? this.currentInteractionTarget
      : null;
    this.#refreshTargets(0);
    const target = displayedGroundTarget ?? this.currentInteractionTarget;
    if (!target) return;

    if (target.type === 'carcass') {
      const loot = this.hunt?.harvest(this.playerPosition);
      if (!loot) return;
      this.inventory.add(loot.itemId, loot.quantity);
      this.#refreshTargets(0);
      this.#syncProgress();
      return;
    }

    if (target.type === 'underground-collectible') {
      const pickup = this.island?.explorationPois?.collectUndergroundTarget?.(target, {
        playerPosition: this.playerPosition,
        canStore: (itemId, quantity) => this.inventory.canAdd(itemId, quantity)
      });
      if (!pickup) return;
      if (!pickup.collected) {
        if (pickup.reason === 'capacity') {
          this.setStatus(`${pickup.label.toUpperCase()} · STORAGE FULL`);
          this.hud?.setObjective('Free shared inventory space before collecting this underground find');
        }
        return;
      }
      this.inventory.add(pickup.resourceId, pickup.quantity);
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus(`${pickup.label.toUpperCase()} · COLLECTED`);
      return;
    }

    const toolId = this.toolbelt?.getEquippedToolId();
    if (target.type === 'underground-ore-node' && toolId === 'pickaxe') {
      if (this.toolPresentation?.isBusy()) return;
      this.player.faceWorldPoint(target.position);
      if (!this.toolPresentation?.playSwing('pickaxe')) return;
      const pickaxeTier = this.equipmentRuntime?.getMaterialTier?.('pickaxe') ?? 'stone';
      const hit = this.island?.explorationPois?.mineOreTarget?.(target, {
        pickaxeTier,
        playerPosition: this.playerPosition
      });
      if (!hit) return;
      if (!hit.mined && hit.reason === 'pickaxe-tier') {
        this.setStatus(
          `${hit.label.toUpperCase()} · REQUIRES ${hit.requiredPickaxeTier.toUpperCase()} PICKAXE`
        );
        return;
      }
      this.equipmentRuntime?.recordUse?.('pickaxe');
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus(
        hit.broken
          ? `${hit.label.toUpperCase()} DEPOSIT BROKEN · ${hit.yield} LOOSE ORE`
          : `${hit.label.toUpperCase()} · ${hit.remainingHits} SWING${hit.remainingHits === 1 ? '' : 'S'} LEFT`
      );
      return;
    }

    if (target.type === 'tree' && toolId === 'axe') {
      if (this.toolPresentation?.isBusy()) return;
      this.player.faceWorldPoint(target.position);
      if (!this.toolPresentation?.playSwing('axe')) return;
      const hit = this.treeHarvest?.chop(this.playerPosition);
      if (!hit) return;
      this.#refreshTargets(0);
      this.#syncProgress();
      if (!hit.chopped) {
        this.setStatus(`TREE · ${hit.remainingHits} SWING${hit.remainingHits === 1 ? '' : 'S'} LEFT`);
      } else {
        this.setStatus(`TREE DOWN · ${hit.dropCount} PHYSICAL LOGS`);
      }
      return;
    }

    if (target.type === 'mineable-ground' && toolId === 'pickaxe') {
      if (!this.player.isFirstPerson?.() || this.toolPresentation?.isBusy()) return;
      if (!this.toolPresentation?.playSwing('pickaxe')) return;
      const hit = this.island?.explorationPois?.mine?.(target);
      if (!hit) return;
      this.equipmentRuntime?.recordUse?.('pickaxe');
      this.#refreshTargets(0);
      this.#syncProgress();
      if (hit.discoveredPockets?.length) {
        this.setStatus(`UNDERGROUND POCKET DISCOVERED · ${hit.excavationCount} CUT${hit.excavationCount === 1 ? '' : 'S'}`);
      } else {
        this.setStatus(`GROUND TUNNELED · ${hit.excavationCount} CUT${hit.excavationCount === 1 ? '' : 'S'}`);
      }
      return;
    }

    if (target.type === 'rock' && toolId === 'pickaxe') {
      if (this.toolPresentation?.isBusy()) return;
      this.player.faceWorldPoint(target.position);
      if (!this.toolPresentation?.playSwing('pickaxe')) return;
      const hit = this.rockHarvest?.mine(this.playerPosition);
      if (!hit) return;
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus(
        hit.broken
          ? `ROCK BROKEN · ${hit.stoneYield} STONES`
          : `ROCK · ${hit.remainingHits} SWING${hit.remainingHits === 1 ? '' : 'S'} LEFT`
      );
      return;
    }

    if (toolId === 'hammer' && (target.type === 'placed-log' || target.type === 'campfire')) {
      if (this.toolPresentation?.isBusy()) return;
      if (target.position) this.player.faceWorldPoint(target.position);
      if (!this.toolPresentation?.playSwing('hammer')) return;
      const demolished = target.type === 'placed-log'
        ? this.physicalLogs?.demolish(this.playerPosition, target.id)
        : this.campfire?.demolish(this.playerPosition);
      if (!demolished) return;
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus(`${demolished.label.toUpperCase()} DISASSEMBLED`);
      return;
    }

    if (target.type === 'physical-resource' && target.resourceId === 'log') {
      const carried = this.physicalLogs?.pickup(this.playerPosition);
      if (!carried) return;
      this.player.getFacingDirection(this.playerFacing);
      this.physicalLogs.update(
        this.playerPosition,
        this.playerFacing,
        this.#currentConstructionAim()
      );
      this.#syncEquippedToolPresentation();
      this.#refreshTargets(0);
      this.#syncProgress();
      return;
    }

    if (target.type === 'resource') {
      const pickup = this.gatherables?.gather(this.playerPosition);
      if (!pickup) return;
      this.inventory.add(pickup.resourceId, pickup.quantity);
      this.#refreshTargets(0);
      this.#syncProgress();
    }
  }

  #tryUseInventoryItem(itemId) {
    if (this.foodRuntime?.useInventoryItem?.(itemId)) return true;
    return Boolean(this.placeableUtilityRuntime?.selectInventoryItem?.(itemId));
  }

  #trySelectTool(toolId) {
    if (!this.toolbelt || !this.inventory) return;
    if (this.physicalLogs?.isCarrying()) {
      this.setStatus('LOG ON SHOULDER · PLACE OR DROP IT FIRST');
      return;
    }

    if (this.campfire?.isPreviewing()) this.campfire.cancelPreview();
    const result = this.toolbelt.select(toolId);
    if (!result.equipped) {
      const missing = result.missing
        .map(item => `${item.itemId.toUpperCase()} ${item.missing}`)
        .join(' · ');
      this.setStatus(`${TOOL_DEFINITIONS[toolId].label.toUpperCase()} · NEED ${missing}`);
      this.hud?.setToolbelt(this.toolbelt.snapshot());
      return;
    }

    this.#syncEquippedToolPresentation();
    this.#refreshTargets(0);
    this.#syncProgress();
    if (result.crafted && TOOL_DEFINITIONS[toolId]) {
      this.setStatus(`CRAFTED ${TOOL_DEFINITIONS[toolId].label.toUpperCase()} · EQUIPPED`);
    }
  }

  #tryLogBuildOption(mode) {
    if (!this.physicalLogs?.isCarrying() || !this.player) return;
    this.player.getPosition(this.playerPosition);
    this.player.getFacingDirection(this.playerFacing);

    if (mode === 'drop') {
      const result = this.physicalLogs.drop(this.playerPosition, this.playerFacing);
      if (!result) return;
      this.#syncEquippedToolPresentation();
      this.#refreshTargets(0);
      this.#syncProgress();
      this.setStatus('LOG DROPPED');
      return;
    }

    if (!this.physicalLogs.setBuildMode(mode)) return;
    this.physicalLogs.update(
      this.playerPosition,
      this.playerFacing,
      this.#currentConstructionAim()
    );
    const state = this.physicalLogs.getBuildState();
    this.hud?.setLogBuildMode(true, state);
    this.#refreshTargets(0);
    this.setStatus(`${state.label.toUpperCase()} · ${state.previewValid ? 'READY' : 'NEEDS SUPPORT / CLEARANCE'}`);
    this.hud?.setObjective(
      state.previewValid
        ? 'Green preview · tap the hand action to place this log'
        : 'Red preview · move or choose another log build mode'
    );
  }

  #tryBuildCampfire() {
    if (!this.player || this.physicalLogs?.isCarrying() || this.campfire?.isBuilt()) return;
    this.player.getPosition(this.playerPosition);
    this.player.getFacingDirection(this.playerFacing);

    if (this.campfire?.isPreviewing()) {
      const validPreview = this.campfire.updatePreview(this.playerPosition, this.playerFacing);
      if (!validPreview) {
        this.setStatus('CAMPFIRE TEMPLATE · NEED CLEAR, FLAT GROUND');
        this.hud?.setObjective('Move until the green campfire template has a valid position');
        return;
      }
      const built = this.campfire.confirmBuild();
      if (!built) {
        this.setStatus('CAMPFIRE · PLACEMENT CHANGED · TRY AGAIN');
        return;
      }
      this.#refreshTargets(0);
      this.#syncProgress();
      return;
    }

    if (!this.campfire?.canBuild()) return;
    const preview = this.campfire.beginPreview(this.playerPosition, this.playerFacing);
    if (!preview) {
      this.setStatus('CAMPFIRE · NEED CLEAR, FLAT GROUND');
      this.hud?.setObjective('Move to flatter open ground · C / campfire');
      return;
    }

    this.setStatus('CAMPFIRE TEMPLATE · CONFIRM PLACEMENT');
    this.hud?.setCampfireAction({
      available: true,
      previewing: true,
      label: 'Confirm campfire placement'
    });
    this.hud?.setObjective('Green template shows placement · tap campfire again to confirm');
  }

  #tryAttack() {
    if (!this.player || !this.hunt || !this.toolbelt || this.physicalLogs?.isCarrying()) return;
    const toolId = this.toolbelt.getEquippedToolId();
    this.player.getPosition(this.playerPosition);

    if (toolId === 'spear') {
      if (this.spearProjectiles?.isActive() || this.player.isSpearThrowing()) return;
      const target = this.hunt.getAttackTarget(this.playerPosition, TOOL_DEFINITIONS.spear.lockRange);
      if (!target) return;
      this.player.faceWorldPoint(target.position);
      const started = this.player.playSpearThrow(() => {
        const releaseOrigin = this.player.getPosition(new THREE.Vector3());
        const launched = this.spearProjectiles.throw({
          origin: releaseOrigin,
          target: () => this.hunt.getProjectileTargetPosition(),
          onHit: () => this.hunt.applyDamage(this.hunt.definition.spearDamage)
        });
        if (launched) {
          this.hunt.alertFrom(releaseOrigin, { cause: 'spear-throw' });
          this.player.setSpearEquipped(false);
        }
        return launched;
      });
      if (!started) return;
      this.currentHuntTarget = null;
      this.hud?.setAttackTarget(null, 'spear');
      return;
    }

    if (toolId === 'sword') {
      if (this.toolPresentation?.isBusy()) return;
      const airborne = !this.player.isGrounded?.();
      const target = this.hunt.getAttackTarget(this.playerPosition, TOOL_DEFINITIONS.sword.range);
      if (target) this.player.faceWorldPoint(target.position);
      this.player.getFacingDirection(this.playerFacing);
      if (!this.toolPresentation?.playSwordStrike({ airborne })) return;
      const hit = this.hunt.meleeAttack(this.playerPosition, {
        range: TOOL_DEFINITIONS.sword.range,
        damage: TOOL_DEFINITIONS.sword.damage,
        direction: this.playerFacing,
        arcDegrees: TOOL_DEFINITIONS.sword.attackArcDegrees
      });
      if (hit) {
        this.#handleCombatResult(hit);
        return;
      }
      this.setStatus(airborne ? 'SWORD · AIR STRIKE' : 'SWORD · STRIKE');
    }
  }

  #handleWildlifeAttack(event) {
    this.player?.receiveWildlifeImpact(event.position, { distance: 1.2 });
    const result = this.survival?.applyDamage?.(event.damage ?? 0, { source: event.animalId });
    this.#syncSurvivalHud();
    if (result?.defeated) {
      this.#recoverPlayerFromDefeat(event.animalId);
      return;
    }

    const damage = Math.max(0, Math.round(result?.damage ?? 0));
    this.setStatus(`${event.label.toUpperCase()} ATTACK · -${damage} HP · CREATE DISTANCE`);
    this.hud?.setObjective('Wolf attack · move away or fight back');
  }

  #syncSurvivalHud() {
    this.hud?.setSurvivalVitals?.(this.survival?.getSnapshot?.());
  }

  #recoverPlayerFromDefeat(source = 'damage') {
    const recovery = this.survival?.recoverAfterDefeat?.();
    const driver = { id: 'player-survival-recovery' };
    const spawn = this.island?.getSpawnPoint?.() ?? { x: 0, z: 91 };
    if (this.player?.beginCinematic?.(driver)) {
      this.player.setCinematicPose?.({
        x: Number(spawn.x) || 0,
        z: Number(spawn.z) || 91,
        yaw: Math.PI,
        snapCamera: true
      });
      this.player.endCinematic?.(driver);
    }

    this.currentHuntTarget = null;
    this.currentInteractionTarget = null;
    this.hud?.setInteractionTarget?.(null);
    this.hud?.setAttackTarget?.(null, this.toolbelt?.getEquippedToolId?.() ?? null);
    this.#syncSurvivalHud();
    this.saveController?.saveNow?.('player-recovery');

    const cause =
      source === 'starvation'
        ? 'STARVATION'
        : source === 'lava'
          ? 'LAVA'
          : 'DAMAGE';
    this.setStatus(`${cause} · RECOVERED AT SHORE`);
    this.hud?.setObjective(
      `Recovered with ${Math.round(recovery?.health ?? 0)} HP · hunger ${Math.round(recovery?.hunger ?? 0)}`
    );
  }

  #handleCombatResult(hit) {
    this.#refreshTargets(0);
    this.#syncProgress();
    if (hit.defeated) {
      this.setStatus(`${hit.label.toUpperCase()} DOWN · GATHER MEAT`);
      return;
    }
    this.setStatus(`${hit.label.toUpperCase()} WOUNDED · ${hit.health}/${hit.maxHealth}`);
  }

  #syncEquippedToolPresentation() {
    const toolId = this.toolbelt?.getEquippedToolId() ?? null;
    const carryingLog = this.physicalLogs?.isCarrying() ?? false;
    const spearInFlight = this.spearProjectiles?.isActive() ?? false;
    const spearThrowing = this.player?.isSpearThrowing() ?? false;
    if (!spearThrowing) {
      this.player?.setSpearEquipped(!carryingLog && !spearInFlight && toolId === 'spear');
    }
    this.toolPresentation?.setEquippedTool(carryingLog ? null : toolId);
  }

  #syncProgress() {
    if (!this.inventory || !this.toolbelt) return;
    this.#syncSurvivalHud();
    const toolId = this.toolbelt.getEquippedToolId();
    const carryingLog = this.physicalLogs?.isCarrying() ?? false;
    const logBuildState = this.physicalLogs?.getBuildState() ?? null;
    const campfireBuilt = this.campfire?.isBuilt() ?? false;
    const campfirePreviewing = this.campfire?.isPreviewing() ?? false;
    const canBuildCampfire = !carryingLog && !campfireBuilt && Boolean(this.campfire?.canBuild());

    this.hud?.setInventory(this.inventory.snapshot());
    this.hud?.setToolbelt(this.toolbelt.snapshot());
    this.hud?.setLogBuildMode(carryingLog, logBuildState);
    this.hud?.setCampfireAction({
      available: canBuildCampfire || campfirePreviewing,
      previewing: campfirePreviewing,
      label: campfirePreviewing ? 'Confirm campfire placement' : 'Preview campfire placement'
    });
    this.#syncEquippedToolPresentation();

    if (carryingLog) {
      const valid = Boolean(logBuildState?.previewValid);
      this.setStatus(`${logBuildState?.label?.toUpperCase() ?? 'LOG'} · ${valid ? 'READY TO PLACE' : 'INVALID PLACEMENT'}`);
      this.hud?.setObjective(
        valid
          ? 'Choose RAW / FLOOR / FRAME / WALL / STAIRS / ROOF · green preview · hand action places'
          : 'Red preview is blocked or unsupported · move or change build mode'
      );
      this.hud?.setAttackTarget(null, toolId);
      return;
    }

    if (campfirePreviewing) {
      this.setStatus('CAMPFIRE TEMPLATE · CONFIRM PLACEMENT');
      this.hud?.setObjective('Green template shows placement · C / campfire again to confirm');
      return;
    }

    if (this.currentInteractionTarget?.type === 'physical-resource') {
      this.setStatus('PHYSICAL LOG · LIFT TO BUILD');
      this.hud?.setObjective('Hand / E · shoulder-carry the whole physical log');
      return;
    }

    if (this.currentInteractionTarget?.type === 'tree') {
      this.setStatus('AXE · TREE IN RANGE');
      this.hud?.setObjective('Axe action · chop tree into physical logs');
      return;
    }

    if (this.currentInteractionTarget?.type === 'underground-collectible') {
      const target = this.currentInteractionTarget;
      const full = target.available === false;
      this.setStatus(
        full
          ? `${target.label.toUpperCase()} · STORAGE FULL`
          : `${target.label.toUpperCase()} · HIDDEN FIND`
      );
      this.hud?.setObjective(
        full
          ? 'Free shared inventory space before collecting this underground find'
          : `Hand / E · collect ${target.label}`
      );
      return;
    }

    if (this.currentInteractionTarget?.type === 'mineable-ground') {
      this.setStatus('PICKAXE · GROUND TARGET');
      this.hud?.setObjective('Pickaxe action · tunnel in the white-dot direction');
      return;
    }

    if (this.currentInteractionTarget?.type === 'rock') {
      this.setStatus('PICKAXE · ROCK IN RANGE');
      this.hud?.setObjective('Pickaxe action · mine large rock into stones');
      return;
    }

    if (this.currentInteractionTarget?.type === 'placed-log' || this.currentInteractionTarget?.type === 'campfire') {
      this.setStatus('HAMMER · DEMOLITION TARGET');
      this.hud?.setObjective('Hammer action · disassemble target');
      return;
    }

    if (this.currentInteractionTarget?.type === 'carcass') {
      this.setStatus('GATHER MEAT');
      this.hud?.setObjective('Hand / E · gather meat');
      return;
    }

    if (this.currentHuntTarget && toolId === 'spear') {
      this.setStatus(`AUTO-LOCK · ${this.currentHuntTarget.label.toUpperCase()}`);
      this.hud?.setObjective('Spear target locked · action / F to throw');
      return;
    }

    if (toolId === 'sword') {
      if (this.currentHuntTarget) {
        this.setStatus(`${this.currentHuntTarget.label.toUpperCase()} · SWORD RANGE`);
        this.hud?.setObjective('Sword action / F · three-strike combo');
      } else {
        this.setStatus('SWORD READY');
        this.hud?.setObjective('Sword action / F · strike whenever the sword is equipped');
      }
      return;
    }

    if (canBuildCampfire) {
      this.setStatus('STICKS + STONES READY · CAMPFIRE');
      this.hud?.setObjective('C / campfire · preview placement first');
      return;
    }

    if (campfireBuilt) {
      this.setStatus('DAY 1 · CAMPFIRE BUILT');
      this.hud?.setObjective('Gather, craft tools, hunt, mine and build with physical logs');
      return;
    }

    if (this.currentInteractionTarget?.type === 'resource') {
      this.setStatus(`GATHER ${this.currentInteractionTarget.label.toUpperCase()}`);
      this.hud?.setObjective('Hand / E · inventory resource');
      return;
    }

    this.setStatus('DAY 1 · GATHER + CRAFT');
    this.hud?.setObjective('Gather sticks, stones and grass · tap bottom tool bar to craft/equip');
  }

  #bindGameplayInput() {
    window.addEventListener('keydown', event => {
      if (event.repeat || this.isPaused()) return;

      if (event.code === 'KeyE') {
        event.preventDefault();
        this.#tryInteract();
      } else if (event.code === 'KeyC') {
        event.preventDefault();
        this.#tryBuildCampfire();
      } else if (event.code === 'KeyF') {
        event.preventDefault();
        this.#tryAttack();
      } else if (event.code === 'KeyB') {
        event.preventDefault();
        if (this.physicalLogs?.isCarrying()) {
          this.physicalLogs.cycleBuildMode();
          this.#tryLogBuildOption(this.physicalLogs.getBuildState().mode);
        }
      } else if (event.code === 'KeyV') {
        event.preventDefault();
        if (this.physicalLogs?.isCarrying()) this.#tryInteract();
      } else if (event.code === 'KeyG') {
        event.preventDefault();
        this.#tryLogBuildOption('drop');
      } else if (/^Digit[1-7]$/.test(event.code)) {
        event.preventDefault();
        const index = Number(event.code.slice(-1)) - 1;
        this.#trySelectTool(TOOLBELT_INPUT_ORDER[index]);
      }
    });
  }
}
