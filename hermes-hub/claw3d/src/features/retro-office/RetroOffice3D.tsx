"use client";

import {
  Pencil,
  Check,
  Map as MapIcon,
  Maximize,
  Menu,
  Monitor,
  Armchair,
  Building2,
  Settings2,
  SquareKanban,
  Camera,
  UserPlus,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Environment, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import { GithubImmersiveScreen } from "@/features/office/screens/GithubImmersiveScreen";
import {
  PhoneBoothImmersiveScreen,
  type PhoneCallStep,
} from "@/features/office/screens/PhoneBoothImmersiveScreen";
import {
  MihrabModel,
  PrayerRugModel,
  WuduStationModel,
} from "@/features/retro-office/objects/musalla";
import type { OfficeUsageAnalyticsParams } from "@/features/office/hooks/useOfficeUsageAnalyticsViewModel";
import type { MockPhoneCallScenario } from "@/lib/office/call/types";
import type { OfficeDeskMonitor } from "@/lib/office/deskMonitor";
import type { OfficeAnimationState } from "@/lib/office/eventTriggers";
import type { StandupMeeting } from "@/lib/office/standup/types";
import type { SkillStatusEntry } from "@/lib/skills/types";
import type { StudioGatewayAdapterType } from "@/lib/studio/settings";
import type {
  TaskBoardCard,
  TaskBoardStatus,
} from "@/features/office/tasks/types";
import { extractSpeechImage } from "@/lib/text/speech-image";
import {
  AGENT_RADIUS,
  BUMP_FREEZE_MS,
  BUMP_RECOVERY_MS,
  CANVAS_H,
  CANVAS_W,
  DESK_STICKY_MS,
  DOOR_LENGTH,
  DOOR_THICKNESS,
  ELEVATION_STEP,
  PING_PONG_APPROACH_SPEED,
  PING_PONG_SESSION_MS,
  ROTATION_STEP_DEG,
  SCALE,
  SEPARATION_STRENGTH,
  SNAP_GRID,
  WALK_SPEED,
  WALL_THICKNESS,
  WORKING_WALK_SPEED_MULTIPLIER,
} from "@/features/retro-office/core/constants";
import {
  ensureOfficeAtm,
  ensureOfficeGymRoom,
  ensureOfficeKanbanBoard,
  ensureOfficePhoneBooth,
  ensureOfficePingPongTable,
  ensureOfficeMusalla,
  ensureOfficeQaLab,
  ensureOfficeJukebox,
  ensureOfficeServerRoom,
  isRetiredPingPongLamp,
  materializeDefaults,
  type OfficeLayoutPreset,
} from "@/features/retro-office/core/furnitureDefaults";
import {
  clampPointToZone,
  DISTRICT_CAMERA_POSITION,
  DISTRICT_CAMERA_TARGET,
  DISTRICT_CAMERA_ZOOM,
  LOCAL_OFFICE_CANVAS_HEIGHT,
  isRemoteOfficeAgentId,
  LOCAL_OFFICE_CANVAS_WIDTH,
  projectFurnitureIntoRemoteOfficeZone,
  REMOTE_OFFICE_ZONE,
  REMOTE_ROAM_POINTS,
} from "@/features/retro-office/core/district";
import {
  buildJanitorActorsForCue,
  pruneExpiredJanitorActors,
} from "@/features/retro-office/core/janitors";
import {
  createWallItem,
  getItemBaseSize,
  getItemRotationRadians,
  nextUid,
  normalizeDegrees,
  resolveItemTypeKey,
  snap,
  toWorld,
} from "@/features/retro-office/core/geometry";
import {
  astar,
  buildNavGrid,
  getDeskLocations,
  getGymWorkoutLocations,
  getJanitorCleaningStops,
  getMeetingSeatLocations,
  getQaLabStations,
  GYM_DEFAULT_TARGET,
  MEETING_OVERFLOW_LOCATIONS,
  QA_LAB_DEFAULT_TARGET,
  resolveDeskIndexForItem,
  resolveGymRoute,
  resolvePhoneBoothRoute,
  resolvePingPongTargets,
  resolveQaLabRoute,
  resolveServerRoomRoute,
  ROAM_POINTS,
  SERVER_ROOM_TARGET,
} from "@/features/retro-office/core/navigation";
import {
  loadFurniture,
  markAtmMigrationApplied,
  markGymRoomMigrationApplied,
  markPhoneBoothMigrationApplied,
  markQaLabMigrationApplied,
  markServerRoomMigrationApplied,
  saveFurniture,
} from "@/features/retro-office/core/persistence";
import type {
  FurnitureItem,
  JanitorActor,
  OfficeAgent,
  QaLabStationLocation,
  RenderAgent,
  SceneActor,
} from "@/features/retro-office/core/types";
import type { NavGrid } from "@/features/retro-office/core/navigation";
import type { OfficeLayoutSnapshot } from "@/lib/office/layoutSnapshot";
import { AgentModel as AgentObjectModel } from "@/features/retro-office/objects/agents";
import { JukeboxModel as InteractiveJukeboxModel } from "@/features/retro-office/objects/Jukebox";
import {
  FurnitureModel as GenericFurnitureModel,
  InstancedFurnitureItems as InstancedFurnitureItemsModel,
  PlacementGhost as FurniturePlacementGhost,
} from "@/features/retro-office/objects/furniture";
import {
  DishwasherModel as KitchenDishwasherModel,
  MicrowaveModel as KitchenMicrowaveModel,
  SinkModel as KitchenSinkModel,
  StoveModel as KitchenStoveModel,
  VendingMachineModel as KitchenVendingMachineModel,
  WallCabinetModel as KitchenWallCabinetModel,
} from "@/features/retro-office/objects/kitchen";
import {
  AtmMachineModel as InteractiveAtmMachineModel,
  DeviceRackModel as InteractiveDeviceRackModel,
  DumbbellRackModel as InteractiveDumbbellRackModel,
  ExerciseBikeModel as InteractiveExerciseBikeModel,
  KettlebellRackModel as InteractiveKettlebellRackModel,
  PingPongTableModel as MachinePingPongTableModel,
  PhoneBoothModel as InteractivePhoneBoothModel,
  PunchingBagModel as InteractivePunchingBagModel,
  QaTerminalModel as InteractiveQaTerminalModel,
  RowingMachineModel as InteractiveRowingMachineModel,
  ServerRackModel as InteractiveServerRackModel,
  ServerTerminalModel as InteractiveServerTerminalModel,
  TestBenchModel as InteractiveTestBenchModel,
  TreadmillModel as InteractiveTreadmillModel,
  WeightBenchModel as InteractiveWeightBenchModel,
  YogaMatModel as InteractiveYogaMatModel,
} from "@/features/retro-office/objects/machines";
import {
  ClockModel as PrimitiveClockModel,
  DoorModel as PrimitiveDoorModel,
  InstancedWallSegmentsModel as PrimitiveInstancedWallSegmentsModel,
  KeyboardModel as PrimitiveKeyboardModel,
  MouseModel as PrimitiveMouseModel,
  MugModel as PrimitiveMugModel,
  RoundTableModel as PrimitiveRoundTableModel,
  TrashCanModel as PrimitiveTrashCanModel,
  WallSegmentModel as PrimitiveWallSegmentModel,
} from "@/features/retro-office/objects/primitives";
import {
  FloorAndWalls as SceneFloorAndWalls,
  WallPictures as SceneWallPictures,
} from "@/features/retro-office/scene/environment";
import {
  CAMERA_PRESETS as CAMERA_PRESET_MAP,
  CameraAnimator as CameraPresetAnimator,
  FollowCamController as FollowCamSystem,
} from "@/features/retro-office/systems/cameraLighting";
import {
  FloorRaycaster as SceneFloorRaycaster,
  GameLoop as SceneGameLoop,
  PingPongBall as ScenePingPongBall,
  SpotlightEffect as SceneSpotlightEffect,
} from "@/features/retro-office/systems/sceneRuntime";
import { applyAgentCollisionBumps } from "@/features/retro-office/systems/NavigationSystem";
import {
  HeatmapSystem as AgentHeatmapSystem,
  TrailSystem as AgentTrailSystem,
} from "@/features/retro-office/systems/visualSystems";
import type { OfficeCleaningCue } from "@/lib/office/janitorReset";

type OfficeDeskMonitorMap = Record<string, OfficeDeskMonitor>;
type RenderAgentUiSnapshot = Pick<RenderAgent, "state" | "status">;
type FeedEvent = {
  id: string;
  name: string;
  text: string;
  ts: number;
  kind?: "status" | "reply";
};

const EMPTY_STRING_RECORD: Record<string, string> = {};
const EMPTY_BOOLEAN_RECORD: Record<string, boolean> = {};
const EMPTY_NUMBER_RECORD: Record<string, number> = {};
const EMPTY_MONITOR_MAP: OfficeDeskMonitorMap = {};
const EMPTY_CLEANING_CUES: OfficeCleaningCue[] = [];
const EMPTY_FEED_EVENTS: FeedEvent[] = [];

type DragState =
  | { kind: "idle" }
  | { kind: "moving"; uid: string }
  | { kind: "placing"; itemType: string };

type PaletteEntry = {
  type: string;
  label: string;
  icon: string;
  defaults: Partial<FurnitureItem>;
};

// ============================================================
// LAYOUT DATA
// ============================================================

const PALETTE: PaletteEntry[] = [
  {
    type: "wall",
    label: "Wall",
    icon: "🧱",
    defaults: { w: 80, h: WALL_THICKNESS },
  },
  {
    type: "door",
    label: "Door",
    icon: "🚪",
    defaults: { w: DOOR_LENGTH, h: DOOR_THICKNESS, facing: 0 },
  },
  {
    type: "desk_cubicle",
    label: "Desk",
    icon: "🖥️",
    defaults: { w: 100, h: 55 },
  },
  { type: "chair", label: "Chair", icon: "🪑", defaults: { facing: 0 } },
  {
    type: "round_table",
    label: "Round Table",
    icon: "⭕",
    defaults: { r: 60 },
  },
  {
    type: "executive_desk",
    label: "Exec Desk",
    icon: "📋",
    defaults: { w: 130, h: 65 },
  },
  { type: "couch", label: "Couch", icon: "🛋️", defaults: { w: 100, h: 40 } },
  {
    type: "couch_v",
    label: "Couch (V)",
    icon: "🛋️",
    defaults: { w: 40, h: 80, vertical: true },
  },
  {
    type: "bookshelf",
    label: "Bookshelf",
    icon: "📚",
    defaults: { w: 80, h: 120 },
  },
  { type: "plant", label: "Plant", icon: "🪴", defaults: {} },
  {
    type: "beanbag",
    label: "Beanbag",
    icon: "🟠",
    defaults: { color: "#e65100" },
  },
  {
    type: "pingpong",
    label: "Ping Pong",
    icon: "🏓",
    defaults: { w: 100, h: 60 },
  },
  {
    type: "table_rect",
    label: "Table",
    icon: "🟫",
    defaults: { w: 80, h: 40 },
  },
  { type: "coffee_machine", label: "Coffee", icon: "☕", defaults: {} },
  { type: "fridge", label: "Fridge", icon: "🧊", defaults: { w: 40, h: 80 } },
  { type: "water_cooler", label: "Water", icon: "💧", defaults: {} },
  { type: "atm", label: "ATM", icon: "🏧", defaults: { facing: 270 } },
  { type: "jukebox", label: "Jukebox", icon: "🎵", defaults: { facing: 0 } },
  {
    type: "kanban_board",
    label: "Kanban Board",
    icon: "📌",
    defaults: { w: 130, h: 65, facing: 90 },
  },
  {
    type: "whiteboard",
    label: "Whiteboard",
    icon: "📝",
    defaults: { w: 10, h: 60 },
  },
  {
    type: "cabinet",
    label: "Cabinet",
    icon: "🗄️",
    defaults: { w: 200, h: 40 },
  },
  {
    type: "dishwasher",
    label: "Dishwasher",
    icon: "🧼",
    defaults: { w: 40, h: 40 },
  },
  {
    type: "stove",
    label: "Stove",
    icon: "🍳",
    defaults: { w: 40, h: 40 },
  },
  {
    type: "microwave",
    label: "Microwave",
    icon: "⏲️",
    defaults: { w: 30, h: 20 },
  },
  {
    type: "wall_cabinet",
    label: "Wall Cabinet",
    icon: "🗄️",
    defaults: { w: 80, h: 20, elevation: 0.9 },
  },
  { type: "computer", label: "Computer", icon: "🖥️", defaults: {} },
  { type: "lamp", label: "Lamp", icon: "💡", defaults: {} },
];

// ============================================================
// CAMERA SETUP — sets lookAt after mount
// ============================================================

function CameraRig({ target }: { target: [number, number, number] }) {
  const { camera } = useThree();
  useEffect(() => {
    camera.lookAt(...target);
    camera.updateProjectionMatrix();
  }, [camera, target]);
  return null;
}

const NOOP_FURNITURE_UID_HANDLER = () => {};
const NOOP_FURNITURE_HANDLER = () => {};
const EMPTY_FURNITURE_ITEMS: FurnitureItem[] = [];

const ReadOnlyFurnitureClone = memo(function ReadOnlyFurnitureClone({
  furniture,
}: {
  furniture: FurnitureItem[];
}) {
  const deskItems = useMemo(
    () => furniture.filter((item) => item.type === "desk_cubicle"),
    [furniture],
  );
  const chairItems = useMemo(
    () => furniture.filter((item) => item.type === "chair"),
    [furniture],
  );
  const wallItems = useMemo(
    () => furniture.filter((item) => item.type === "wall"),
    [furniture],
  );

  return (
    <Suspense fallback={null}>
      <PrimitiveInstancedWallSegmentsModel items={wallItems} />
      <InstancedFurnitureItemsModel itemType="desk_cubicle" items={deskItems} />
      <InstancedFurnitureItemsModel itemType="chair" items={chairItems} />
      {furniture.map((item) =>
        item.type === "wall" ||
        item.type === "desk_cubicle" ||
        item.type === "chair" ? null : item.type === "door" ? (
          <PrimitiveDoorModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "round_table" ? (
          <PrimitiveRoundTableModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "keyboard" ? (
          <PrimitiveKeyboardModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "mouse" ? (
          <PrimitiveMouseModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "trash" ? (
          <PrimitiveTrashCanModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "mug" ? (
          <PrimitiveMugModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "clock" ? (
          <PrimitiveClockModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "prayer_rug" ? (
          <PrayerRugModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "mihrab" ? (
          <MihrabModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "wudu_station" ? (
          <WuduStationModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "atm" ? (
          <InteractiveAtmMachineModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "phone_booth" ? (
          <InteractivePhoneBoothModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            doorOpen={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "server_rack" ? (
          <InteractiveServerRackModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "server_terminal" ? (
          <InteractiveServerTerminalModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "vending" ? (
          <KitchenVendingMachineModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "sink" ? (
          <KitchenSinkModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "dishwasher" ? (
          <KitchenDishwasherModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "pingpong" ? (
          <MachinePingPongTableModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "qa_terminal" ? (
          <InteractiveQaTerminalModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "device_rack" ? (
          <InteractiveDeviceRackModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "test_bench" ? (
          <InteractiveTestBenchModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "treadmill" ? (
          <InteractiveTreadmillModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "weight_bench" ? (
          <InteractiveWeightBenchModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "dumbbell_rack" ? (
          <InteractiveDumbbellRackModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "exercise_bike" ? (
          <InteractiveExerciseBikeModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "rowing_machine" ? (
          <InteractiveRowingMachineModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "kettlebell_rack" ? (
          <InteractiveKettlebellRackModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "punching_bag" ? (
          <InteractivePunchingBagModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "yoga_mat" ? (
          <InteractiveYogaMatModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "stove" ? (
          <KitchenStoveModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "microwave" ? (
          <KitchenMicrowaveModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : item.type === "wall_cabinet" ? (
          <KitchenWallCabinetModel
            key={item._uid}
            item={item}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ) : (
          <GenericFurnitureModel
            key={item._uid}
            item={item}
            isSelected={false}
            isHovered={false}
            editMode={false}
            onPointerDown={NOOP_FURNITURE_UID_HANDLER}
            onPointerOver={NOOP_FURNITURE_UID_HANDLER}
            onPointerOut={NOOP_FURNITURE_HANDLER}
          />
        ),
      )}
    </Suspense>
  );
});

function AdaptiveDprController() {
  const { gl, setDpr } = useThree();
  const currentDprRef = useRef(1.25);
  const frameCounterRef = useRef(0);
  const avgDeltaRef = useRef(1 / 60);

  useEffect(() => {
    const initialDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    currentDprRef.current = initialDpr;
    setDpr(initialDpr);
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        currentDprRef.current = 0.85;
        setDpr(0.85);
        return;
      }
      const restoredDpr = Math.min(window.devicePixelRatio || 1, 1.5);
      currentDprRef.current = restoredDpr;
      setDpr(restoredDpr);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [setDpr]);

  useFrame((_, delta) => {
    if (document.visibilityState !== "visible") return;
    avgDeltaRef.current = avgDeltaRef.current * 0.92 + delta * 0.08;
    frameCounterRef.current += 1;
    if (frameCounterRef.current < 45) return;
    frameCounterRef.current = 0;

    const maxDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const minDpr = 0.85;
    let nextDpr = currentDprRef.current;
    if (avgDeltaRef.current > 1 / 42) {
      nextDpr = Math.max(minDpr, currentDprRef.current - 0.1);
    } else if (avgDeltaRef.current < 1 / 57) {
      nextDpr = Math.min(maxDpr, currentDprRef.current + 0.05);
    }
    if (Math.abs(nextDpr - currentDprRef.current) < 0.025) return;
    currentDprRef.current = nextDpr;
    setDpr(Number(nextDpr.toFixed(2)));
    gl.info.reset();
  });

  return null;
}

// Asset model definitions live in `src/features/retro-office/objects`.

// ============================================================
// AGENT TICK HOOK — pure-ref, zero React re-renders per frame
// ============================================================

// `useAgentTick()` is the scene-side consumer of derived office state. Upstream modules decide
// which room an agent should prefer; this hook turns those holds plus authored furniture into
// concrete targets, paths, and per-frame actor motion.
function useAgentTick(
  agents: SceneActor[],
  deskLocations: { x: number; y: number }[],
  assignedDeskIndexByAgentId: Record<string, number> = {},
  gymWorkoutLocations: {
    x: number;
    y: number;
    facing: number;
    workoutStyle: "run" | "lift" | "bike" | "box" | "row" | "stretch";
  }[],
  qaLabStations: QaLabStationLocation[],
  meetingSeatLocations: { x: number; y: number; facing: number }[],
  furnitureRef: React.RefObject<FurnitureItem[]>,
  lastSeenByAgentId: Record<string, number> = {},
  deskHoldByAgentId: Record<string, boolean> = {},
  danceUntilByAgentId: Record<string, number> = {},
  gymHoldByAgentId: Record<string, boolean> = {},
  phoneBoothHoldByAgentId: Record<string, boolean> = {},
  qaHoldByAgentId: Record<string, boolean> = {},
  githubReviewByAgentId: Record<string, boolean> = {},
  standupMeeting: StandupMeeting | null = null,
) {
  const renderAgentsRef = useRef<RenderAgent[]>([]);
  const renderAgentLookupRef = useRef<Map<string, RenderAgent>>(new Map());
  const deskByAgentRef = useRef<Map<string, number>>(new Map());
  const gymByAgentRef = useRef<Map<string, number>>(new Map());
  const qaByAgentRef = useRef<Map<string, number>>(new Map());
  const stickyUntilRef = useRef<Map<string, number>>(new Map());
  const nextGymRef = useRef(0);
  const nextQaRef = useRef(0);

  // Nav grid is rebuilt lazily whenever the furniture array reference changes.
  const navGridRef = useRef<NavGrid | null>(null);
  const gridSourceRef = useRef<FurnitureItem[]>([]);

  const getNavGrid = useCallback((): NavGrid => {
    const furniture = furnitureRef.current ?? [];
    if (navGridRef.current === null || gridSourceRef.current !== furniture) {
      navGridRef.current = buildNavGrid(furniture);
      gridSourceRef.current = furniture;
    }
    return navGridRef.current;
  }, [furnitureRef]);

  const planPath = useCallback(
    (fx: number, fy: number, tx: number, ty: number) =>
      astar(fx, fy, tx, ty, getNavGrid()),
    [getNavGrid],
  );
  const pickRoamPoint = useCallback((agentId: string) => {
    if (isRemoteOfficeAgentId(agentId)) {
      return REMOTE_ROAM_POINTS[
        Math.floor(Math.random() * REMOTE_ROAM_POINTS.length)
      ];
    }
    return ROAM_POINTS[Math.floor(Math.random() * ROAM_POINTS.length)];
  }, []);
  const pickSpawnPoint = useCallback((agentId: string) => {
    if (isRemoteOfficeAgentId(agentId)) {
      return REMOTE_ROAM_POINTS[
        Math.floor(Math.random() * REMOTE_ROAM_POINTS.length)
      ];
    }
    return {
      x: Math.random() * 800 + 100,
      y: Math.random() * 500 + 100,
    };
  }, []);

  const standupActive =
    standupMeeting?.phase === "gathering" ||
    standupMeeting?.phase === "in_progress";
  const meetingParticipants = useMemo(
    () =>
      new Set(standupActive ? (standupMeeting?.participantOrder ?? []) : []),
    [standupActive, standupMeeting?.participantOrder],
  );
  const resolveMeetingTarget = useCallback(
    (agentId: string) => {
      const participantOrder = standupMeeting?.participantOrder ?? [];
      const targetIndex = participantOrder.indexOf(agentId);
      const seats = [...meetingSeatLocations, ...MEETING_OVERFLOW_LOCATIONS];
      const fallbackSeat = seats[0] ?? { x: 145, y: 118, facing: Math.PI };
      if (targetIndex < 0) return fallbackSeat;
      return seats[targetIndex] ?? fallbackSeat;
    },
    [meetingSeatLocations, standupMeeting?.participantOrder],
  );

  useEffect(() => {
    const activeIds = new Set(agents.map((a) => a.id));
    for (const id of deskByAgentRef.current.keys())
      if (!activeIds.has(id)) deskByAgentRef.current.delete(id);
    for (const id of gymByAgentRef.current.keys())
      if (!activeIds.has(id)) gymByAgentRef.current.delete(id);
    for (const id of qaByAgentRef.current.keys())
      if (!activeIds.has(id)) qaByAgentRef.current.delete(id);
    for (const id of stickyUntilRef.current.keys())
      if (!activeIds.has(id)) stickyUntilRef.current.delete(id);

    const currentMap = new Map(renderAgentsRef.current.map((a) => [a.id, a]));
    const next: RenderAgent[] = [];

    agents.forEach((agent, idx) => {
      const now = Date.now();
      const existing = currentMap.get(agent.id);
      const isJanitor = "role" in agent && agent.role === "janitor";
      if (isJanitor) {
        const route = agent.janitorRoute;
        const spawn = route[0] ?? { x: 400, y: 400, facing: Math.PI / 2 };
        const initialRouteIndex = route.length > 1 ? 1 : 0;
        const initialTarget = route[initialRouteIndex] ?? spawn;
        if (existing) {
          next.push({
            ...existing,
            ...agent,
            targetX: existing.targetX,
            targetY: existing.targetY,
            janitorRouteIndex: existing.janitorRouteIndex ?? initialRouteIndex,
            janitorPauseUntil: existing.janitorPauseUntil,
          } as RenderAgent);
          return;
        }
        next.push({
          ...agent,
          x: spawn.x,
          y: spawn.y,
          targetX: initialTarget.x,
          targetY: initialTarget.y,
          path:
            initialRouteIndex === 0
              ? []
              : planPath(spawn.x, spawn.y, initialTarget.x, initialTarget.y),
          frame: 0,
          walkSpeed: WALK_SPEED * 0.82,
          phaseOffset: Math.random() * Math.PI * 2,
          state: initialRouteIndex === 0 ? "standing" : "walking",
          facing: spawn.facing,
          janitorRouteIndex: initialRouteIndex,
        } as RenderAgent);
        return;
      }
      const assignedDeskIndex = assignedDeskIndexByAgentId[agent.id];
      if (
        typeof assignedDeskIndex === "number" &&
        assignedDeskIndex >= 0 &&
        assignedDeskIndex < Math.max(deskLocations.length, 1)
      ) {
        deskByAgentRef.current.set(agent.id, assignedDeskIndex);
      } else {
        deskByAgentRef.current.delete(agent.id);
      }
      if (!gymByAgentRef.current.has(agent.id)) {
        gymByAgentRef.current.set(
          agent.id,
          nextGymRef.current % Math.max(gymWorkoutLocations.length, 1),
        );
        nextGymRef.current += 1;
      }
      if (!qaByAgentRef.current.has(agent.id)) {
        qaByAgentRef.current.set(
          agent.id,
          nextQaRef.current % Math.max(qaLabStations.length, 1),
        );
        nextQaRef.current += 1;
      }
      const explicitDeskHold = Boolean(deskHoldByAgentId[agent.id]);
      const explicitGymHold = Boolean(gymHoldByAgentId[agent.id]);
      const explicitPhoneBoothHold = Boolean(phoneBoothHoldByAgentId[agent.id]);
      const explicitQaHold = Boolean(qaHoldByAgentId[agent.id]);
      const explicitGithubHold = Boolean(githubReviewByAgentId[agent.id]);
      if (
        explicitGymHold &&
        gymWorkoutLocations.length > 0 &&
        existing?.interactionTarget !== "gym"
      ) {
        gymByAgentRef.current.set(
          agent.id,
          nextGymRef.current % Math.max(gymWorkoutLocations.length, 1),
        );
        nextGymRef.current += 1;
      }
      if (
        explicitQaHold &&
        qaLabStations.length > 0 &&
        existing?.interactionTarget !== "qa_lab"
      ) {
        qaByAgentRef.current.set(
          agent.id,
          nextQaRef.current % Math.max(qaLabStations.length, 1),
        );
        nextQaRef.current += 1;
      }
      const deskIdx = deskByAgentRef.current.get(agent.id);
      const gymIdx =
        gymByAgentRef.current.get(agent.id) ??
        idx % Math.max(gymWorkoutLocations.length, 1);
      const qaIdx =
        qaByAgentRef.current.get(agent.id) ??
        idx % Math.max(qaLabStations.length, 1);
      const deskPos =
        typeof deskIdx === "number" ? (deskLocations[deskIdx] ?? null) : null;
      // Unassigned agents intentionally have no synthetic desk fallback. Desk routing is now
      // driven by persisted workspace assignments instead of sequential scene-local ownership.
      if (!deskPos) {
        stickyUntilRef.current.delete(agent.id);
      }
      const gymWorkoutPos = gymWorkoutLocations[gymIdx] ?? GYM_DEFAULT_TARGET;
      const qaStationPos = qaLabStations[qaIdx] ?? {
        ...QA_LAB_DEFAULT_TARGET,
        stationType: "console" as const,
      };
      const explicitMeetingHold =
        standupActive && meetingParticipants.has(agent.id);
      const meetingTarget = explicitMeetingHold
        ? resolveMeetingTarget(agent.id)
        : null;
      const phoneBoothItem =
        (furnitureRef.current ?? []).find(
          (item) => item.type === "phone_booth",
        ) ?? null;

      if (agent.status === "working" && !explicitDeskHold && deskPos)
        stickyUntilRef.current.set(agent.id, now + DESK_STICKY_MS);
      const stickyUntil = stickyUntilRef.current.get(agent.id) ?? 0;
      const effectiveStatus: OfficeAgent["status"] =
        agent.status === "error"
          ? "error"
          : explicitMeetingHold ||
              explicitDeskHold ||
              explicitGymHold ||
              explicitPhoneBoothHold ||
              explicitQaHold ||
              explicitGithubHold ||
              agent.status === "working" ||
              stickyUntil > now
            ? "working"
            : "idle";

      let ns: Partial<RenderAgent> = {};
      if (existing) {
        ns = { ...existing };
        if (explicitMeetingHold && meetingTarget) {
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "meeting_room";
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          const targetChanged =
            existing.targetX !== meetingTarget.x ||
            existing.targetY !== meetingTarget.y ||
            existing.interactionTarget !== "meeting_room";
          ns.targetX = meetingTarget.x;
          ns.targetY = meetingTarget.y;
          if (targetChanged) {
            ns.path = planPath(
              existing.x,
              existing.y,
              meetingTarget.x,
              meetingTarget.y,
            );
          }
          ns.state =
            Math.hypot(
              existing.x - meetingTarget.x,
              existing.y - meetingTarget.y,
            ) < 15
              ? "sitting"
              : "walking";
          ns.facing = meetingTarget.facing;
        } else if (explicitGymHold) {
          const gymRoute = resolveGymRoute(
            existing.x,
            existing.y,
            gymWorkoutPos,
          );
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "gym";
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = gymRoute.stage;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = gymWorkoutPos.workoutStyle;
          const targetChanged =
            existing.targetX !== gymRoute.targetX ||
            existing.targetY !== gymRoute.targetY ||
            existing.gymStage !== gymRoute.stage;
          ns.targetX = gymRoute.targetX;
          ns.targetY = gymRoute.targetY;
          if (targetChanged) {
            ns.path = planPath(
              existing.x,
              existing.y,
              gymRoute.targetX,
              gymRoute.targetY,
            );
          }
          ns.state =
            Math.hypot(
              existing.x - gymRoute.targetX,
              existing.y - gymRoute.targetY,
            ) < 15
              ? gymRoute.stage === "workout"
                ? "working_out"
                : "standing"
              : "walking";
          ns.facing = gymRoute.facing;
        } else if (explicitQaHold) {
          const qaLabRoute = resolveQaLabRoute(
            existing.x,
            existing.y,
            qaStationPos,
          );
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "qa_lab";
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = qaLabRoute.stage;
          ns.qaLabStationType = qaStationPos.stationType;
          ns.workoutStyle = undefined;
          const targetChanged =
            existing.targetX !== qaLabRoute.targetX ||
            existing.targetY !== qaLabRoute.targetY ||
            existing.qaLabStage !== qaLabRoute.stage;
          ns.targetX = qaLabRoute.targetX;
          ns.targetY = qaLabRoute.targetY;
          if (targetChanged) {
            ns.path = planPath(
              existing.x,
              existing.y,
              qaLabRoute.targetX,
              qaLabRoute.targetY,
            );
          }
          ns.state =
            Math.hypot(
              existing.x - qaLabRoute.targetX,
              existing.y - qaLabRoute.targetY,
            ) < 15
              ? "standing"
              : "walking";
          ns.facing = qaLabRoute.facing;
        } else if (explicitGithubHold) {
          const serverRoomRoute = resolveServerRoomRoute(
            existing.x,
            existing.y,
          );
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "server_room";
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = serverRoomRoute.stage;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          const targetChanged =
            existing.targetX !== serverRoomRoute.targetX ||
            existing.targetY !== serverRoomRoute.targetY ||
            existing.serverRoomStage !== serverRoomRoute.stage;
          ns.targetX = serverRoomRoute.targetX;
          ns.targetY = serverRoomRoute.targetY;
          if (targetChanged) {
            ns.path = planPath(
              existing.x,
              existing.y,
              serverRoomRoute.targetX,
              serverRoomRoute.targetY,
            );
          }
          ns.state =
            Math.hypot(
              existing.x - serverRoomRoute.targetX,
              existing.y - serverRoomRoute.targetY,
            ) < 15
              ? "standing"
              : "walking";
          ns.facing = serverRoomRoute.facing;
        } else if (explicitPhoneBoothHold) {
          const phoneBoothRoute = resolvePhoneBoothRoute(
            phoneBoothItem,
            existing.x,
            existing.y,
          );
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "phone_booth";
          ns.phoneBoothStage = phoneBoothRoute.stage;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          const targetChanged =
            existing.targetX !== phoneBoothRoute.targetX ||
            existing.targetY !== phoneBoothRoute.targetY ||
            existing.phoneBoothStage !== phoneBoothRoute.stage;
          ns.targetX = phoneBoothRoute.targetX;
          ns.targetY = phoneBoothRoute.targetY;
          if (targetChanged) {
            ns.path = planPath(
              existing.x,
              existing.y,
              phoneBoothRoute.targetX,
              phoneBoothRoute.targetY,
            );
          }
          ns.state =
            Math.hypot(
              existing.x - phoneBoothRoute.targetX,
              existing.y - phoneBoothRoute.targetY,
            ) < 15
              ? "standing"
              : "walking";
          ns.facing = phoneBoothRoute.facing;
        } else if (effectiveStatus === "working" && deskPos) {
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = "desk";
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          const targetChanged =
            existing.targetX !== deskPos.x || existing.targetY !== deskPos.y;
          ns.targetX = deskPos.x;
          ns.targetY = deskPos.y;
          if (targetChanged)
            ns.path = planPath(existing.x, existing.y, deskPos.x, deskPos.y);
          ns.state =
            Math.hypot(existing.x - deskPos.x, existing.y - deskPos.y) < 15
              ? "sitting"
              : "walking";
        } else if (effectiveStatus === "working") {
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = undefined;
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          ns.targetX = existing.x;
          ns.targetY = existing.y;
          ns.path = [];
          ns.state = "standing";
        } else if (effectiveStatus === "error") {
          ns.pingPongUntil = undefined;
          ns.pingPongTargetX = undefined;
          ns.pingPongTargetY = undefined;
          ns.pingPongFacing = undefined;
          ns.pingPongPartnerId = undefined;
          ns.pingPongTableUid = undefined;
          ns.pingPongSide = undefined;
          ns.walkSpeed =
            existing.pingPongPreviousWalkSpeed ?? existing.walkSpeed;
          ns.pingPongPreviousWalkSpeed = undefined;
          ns.interactionTarget = undefined;
          ns.phoneBoothStage = undefined;
          ns.serverRoomStage = undefined;
          ns.gymStage = undefined;
          ns.qaLabStage = undefined;
          ns.qaLabStationType = undefined;
          ns.workoutStyle = undefined;
          ns.targetX = existing.x;
          ns.targetY = existing.y;
          ns.path = [];
          ns.state = "standing";
        }
        if (effectiveStatus !== existing.status) {
          if (effectiveStatus === "working") {
            const serverRoomRoute = resolveServerRoomRoute(
              existing.x,
              existing.y,
            );
            const phoneBoothRoute = resolvePhoneBoothRoute(
              phoneBoothItem,
              existing.x,
              existing.y,
            );
            const gymRoute = resolveGymRoute(
              existing.x,
              existing.y,
              gymWorkoutPos,
            );
            const qaLabRoute = resolveQaLabRoute(
              existing.x,
              existing.y,
              qaStationPos,
            );
            const nextTarget =
              explicitMeetingHold && meetingTarget
                ? { x: meetingTarget.x, y: meetingTarget.y }
                : explicitGymHold
                  ? { x: gymRoute.targetX, y: gymRoute.targetY }
                  : explicitPhoneBoothHold
                    ? {
                        x: phoneBoothRoute.targetX,
                        y: phoneBoothRoute.targetY,
                      }
                    : explicitQaHold
                      ? { x: qaLabRoute.targetX, y: qaLabRoute.targetY }
                      : explicitGithubHold
                        ? {
                            x: serverRoomRoute.targetX,
                            y: serverRoomRoute.targetY,
                          }
                        : deskPos;
            if (!nextTarget) {
              ns.interactionTarget = undefined;
              ns.serverRoomStage = undefined;
              ns.gymStage = undefined;
              ns.qaLabStage = undefined;
              ns.qaLabStationType = undefined;
              ns.workoutStyle = undefined;
              ns.targetX = existing.x;
              ns.targetY = existing.y;
              ns.path = [];
              ns.state = "standing";
              next.push({
                ...agent,
                ...ns,
                status: effectiveStatus,
              } as RenderAgent);
              return;
            }
            ns.interactionTarget = explicitMeetingHold
              ? "meeting_room"
              : explicitGymHold
                ? "gym"
                : explicitPhoneBoothHold
                  ? "phone_booth"
                  : explicitQaHold
                    ? "qa_lab"
                    : explicitGithubHold
                      ? "server_room"
                      : "desk";
            ns.phoneBoothStage =
              explicitMeetingHold ||
              explicitGymHold ||
              !explicitPhoneBoothHold
                ? undefined
                : phoneBoothRoute.stage;
            ns.serverRoomStage = explicitMeetingHold
              ? undefined
              : explicitGymHold
                ? undefined
                : explicitPhoneBoothHold
                  ? undefined
                  : explicitGithubHold
                    ? serverRoomRoute.stage
                    : undefined;
            ns.gymStage = explicitMeetingHold
              ? undefined
              : explicitGymHold
                ? gymRoute.stage
                : undefined;
            ns.qaLabStage = explicitMeetingHold
              ? undefined
              : explicitPhoneBoothHold
                ? undefined
                : explicitQaHold
                  ? qaLabRoute.stage
                  : undefined;
            ns.qaLabStationType = explicitQaHold
              ? qaStationPos.stationType
              : undefined;
            ns.workoutStyle = explicitGymHold
              ? gymWorkoutPos.workoutStyle
              : undefined;
            ns.targetX = nextTarget.x;
            ns.targetY = nextTarget.y;
            ns.path = planPath(
              existing.x,
              existing.y,
              nextTarget.x,
              nextTarget.y,
            );
            ns.state = "walking";
          } else if (effectiveStatus === "error") {
            ns.interactionTarget = undefined;
            ns.phoneBoothStage = undefined;
            ns.serverRoomStage = undefined;
            ns.gymStage = undefined;
            ns.qaLabStage = undefined;
            ns.qaLabStationType = undefined;
            ns.workoutStyle = undefined;
            ns.targetX = existing.x;
            ns.targetY = existing.y;
            ns.path = [];
            ns.state = "standing";
          } else if (existing.status === "working") {
            ns.interactionTarget = undefined;
            ns.phoneBoothStage = undefined;
            ns.serverRoomStage = undefined;
            ns.gymStage = undefined;
            ns.qaLabStage = undefined;
            ns.qaLabStationType = undefined;
            ns.workoutStyle = undefined;
            const r = pickRoamPoint(agent.id);
            ns.targetX = r.x;
            ns.targetY = r.y;
            ns.path = planPath(existing.x, existing.y, r.x, r.y);
            ns.state = "walking";
          }
        }
      } else {
        // New agent — spawn at a random position and plan path to first target.
        const { x: sx, y: sy } = pickSpawnPoint(agent.id);
        const serverRoomRoute = resolveServerRoomRoute(sx, sy);
        const phoneBoothRoute = resolvePhoneBoothRoute(phoneBoothItem, sx, sy);
        const gymRoute = resolveGymRoute(sx, sy, gymWorkoutPos);
        const qaLabRoute = resolveQaLabRoute(sx, sy, qaStationPos);
        const initialTarget =
          effectiveStatus === "working"
            ? explicitMeetingHold && meetingTarget
              ? {
                  x: meetingTarget.x,
                  y: meetingTarget.y,
                }
              : explicitGymHold
                ? {
                    x: gymRoute.targetX,
                    y: gymRoute.targetY,
                  }
                : explicitPhoneBoothHold
                  ? {
                      x: phoneBoothRoute.targetX,
                      y: phoneBoothRoute.targetY,
                    }
                  : explicitQaHold
                    ? {
                        x: qaLabRoute.targetX,
                        y: qaLabRoute.targetY,
                      }
                    : explicitGithubHold
                      ? {
                          x: serverRoomRoute.targetX,
                          y: serverRoomRoute.targetY,
                        }
                      : (deskPos ?? { x: sx, y: sy })
            : { x: sx, y: sy };
        ns = {
          x: sx,
          y: sy,
          targetX: initialTarget.x,
          targetY: initialTarget.y,
          path: planPath(sx, sy, initialTarget.x, initialTarget.y),
          frame: 0,
          walkSpeed: WALK_SPEED * (0.7 + Math.random() * 0.6),
          phaseOffset: Math.random() * Math.PI * 2,
          state:
            effectiveStatus === "working" &&
            (explicitMeetingHold ||
              explicitGymHold ||
              explicitPhoneBoothHold ||
              explicitQaHold ||
              explicitGithubHold ||
              deskPos)
              ? "walking"
              : "standing",
          interactionTarget: explicitMeetingHold
            ? "meeting_room"
            : explicitGymHold
              ? "gym"
              : explicitPhoneBoothHold
                ? "phone_booth"
                : explicitQaHold
                  ? "qa_lab"
                  : explicitGithubHold
                    ? "server_room"
                    : deskPos
                      ? "desk"
                      : undefined,
          phoneBoothStage:
            explicitMeetingHold ||
            explicitGymHold ||
            !explicitPhoneBoothHold
              ? undefined
              : phoneBoothRoute.stage,
          serverRoomStage:
            explicitMeetingHold ||
            explicitGymHold ||
            explicitPhoneBoothHold ||
            !explicitGithubHold
              ? undefined
              : serverRoomRoute.stage,
          gymStage:
            explicitMeetingHold || !explicitGymHold
              ? undefined
              : gymRoute.stage,
          qaLabStage:
            explicitMeetingHold ||
            explicitPhoneBoothHold ||
            !explicitQaHold
              ? undefined
              : qaLabRoute.stage,
          qaLabStationType: explicitQaHold
            ? qaStationPos.stationType
            : undefined,
          workoutStyle: explicitGymHold
            ? gymWorkoutPos.workoutStyle
            : undefined,
          facing:
            explicitMeetingHold && meetingTarget
              ? meetingTarget.facing
              : Math.PI / 2,
        };
      }
      next.push({ ...agent, ...ns, status: effectiveStatus } as RenderAgent);
    });
    renderAgentsRef.current = next;
    const renderAgentLookup = renderAgentLookupRef.current;
    renderAgentLookup.clear();
    for (const agent of next) {
      renderAgentLookup.set(agent.id, agent);
    }
  }, [
    agents,
    assignedDeskIndexByAgentId,
    deskHoldByAgentId,
    deskLocations,
    furnitureRef,
    gymHoldByAgentId,
    gymWorkoutLocations,
    phoneBoothHoldByAgentId,
    qaHoldByAgentId,
    qaLabStations,
    githubReviewByAgentId,
    meetingParticipants,
    meetingSeatLocations,
    pickRoamPoint,
    pickSpawnPoint,
    planPath,
    resolveMeetingTarget,
    standupActive,
    standupMeeting,
  ]);

  // Tick called each frame — follows A* waypoints, no React state.
  const tick = () => {
    const grid = getNavGrid();
    const now = Date.now();
    const furnitureItems = furnitureRef.current ?? [];
    const phoneBoothItem =
      furnitureItems.find((item) => item.type === "phone_booth") ?? null;
    const socialFurniture = furnitureItems.filter((item) =>
      [
        "couch",
        "couch_v",
        "beanbag",
        "coffee_machine",
        "water_cooler",
      ].includes(item.type),
    );
    const awayFurniture = socialFurniture.filter((item) =>
      ["couch", "couch_v", "beanbag"].includes(item.type),
    );
    const moved = renderAgentsRef.current.map((agent) => {
      const isJanitor = "role" in agent && agent.role === "janitor";
      if (isJanitor && agent.janitorPauseUntil !== undefined) {
        if (now < agent.janitorPauseUntil) {
          return {
            ...agent,
            state: "standing" as const,
            frame: agent.frame + 1,
          };
        }
        const nextRouteIndex = (agent.janitorRouteIndex ?? 0) + 1;
        const nextTarget = agent.janitorRoute[nextRouteIndex];
        if (!nextTarget) {
          return {
            ...agent,
            janitorPauseUntil: undefined,
            state: "standing" as const,
            frame: agent.frame + 1,
          };
        }
        return {
          ...agent,
          janitorPauseUntil: undefined,
          janitorRouteIndex: nextRouteIndex,
          targetX: nextTarget.x,
          targetY: nextTarget.y,
          path: astar(agent.x, agent.y, nextTarget.x, nextTarget.y, grid),
          facing: nextTarget.facing,
          state: "walking" as const,
          frame: agent.frame + 1,
        };
      }
      if (agent.pingPongUntil !== undefined && now >= agent.pingPongUntil) {
        return {
          ...agent,
          walkSpeed: agent.pingPongPreviousWalkSpeed ?? agent.walkSpeed,
          pingPongUntil: undefined,
          pingPongTargetX: undefined,
          pingPongTargetY: undefined,
          pingPongFacing: undefined,
          pingPongPartnerId: undefined,
          pingPongTableUid: undefined,
          pingPongSide: undefined,
          pingPongPreviousWalkSpeed: undefined,
          targetX: agent.x,
          targetY: agent.y,
          path: [],
          state: "standing" as const,
          frame: agent.frame + 1,
        };
      }
      // Bumped agents are frozen: legs stop, no movement.
      // When the timer expires, resume walking from the same spot and briefly
      // ignore further collisions so both agents can peel away cleanly.
      if (agent.bumpedUntil !== undefined) {
        if (now < agent.bumpedUntil) {
          return {
            ...agent,
            state: "standing" as const,
            frame: agent.frame + 1,
          };
        }
        return {
          ...agent,
          bumpedUntil: undefined,
          bumpTalkUntil: undefined,
          collisionCooldownUntil: now + BUMP_RECOVERY_MS,
          state: "walking" as const,
          path: astar(agent.x, agent.y, agent.targetX, agent.targetY, grid),
          frame: agent.frame + 1,
        };
      }
      const baseSpeed = agent.walkSpeed ?? WALK_SPEED;
      const speed =
        agent.status === "working" && agent.state !== "sitting"
          ? baseSpeed * WORKING_WALK_SPEED_MULTIPLIER
          : baseSpeed;
      // Move toward the first waypoint. An empty path means astar found no route —
      // the agent stays put instead of walking through walls toward the raw target.
      const path = agent.path ?? [];
      const wpX = path.length > 0 ? path[0].x : agent.x;
      const wpY = path.length > 0 ? path[0].y : agent.y;
      const dx = wpX - agent.x,
        dy = wpY - agent.y;
      const dist = Math.hypot(dx, dy);

      let ns = agent.state,
        nx = agent.x,
        ny = agent.y,
        nf = agent.facing,
        npath = path;

      if (dist > speed) {
        nx = agent.x + (dx / dist) * speed;
        ny = agent.y + (dy / dist) * speed;
        // atan2(dx, dy) gives the rotation.y angle for the direction of travel
        // (local +Z aligns with the movement vector when rotation.y = atan2(dx, dy)).
        nf = Math.atan2(dx, dy);
        ns = "walking";
      } else {
        // Reached current waypoint — advance or finalise.
        nx = wpX;
        ny = wpY;
        if (path.length > 1) {
          npath = path.slice(1);
          ns = "walking";
        } else {
          npath = [];
          if (isJanitor) {
            const routeIndex = agent.janitorRouteIndex ?? 0;
            const currentStop =
              agent.janitorRoute[routeIndex] ?? agent.janitorRoute.at(-1);
            return {
              ...agent,
              x: nx,
              y: ny,
              facing: currentStop?.facing ?? nf,
              state: "standing" as const,
              path: [],
              janitorPauseUntil:
                routeIndex < agent.janitorRoute.length - 1
                  ? now + agent.janitorPauseMs
                  : undefined,
              frame: agent.frame + 1,
            };
          }
          if (agent.pingPongUntil !== undefined) {
            nx = agent.pingPongTargetX ?? nx;
            ny = agent.pingPongTargetY ?? ny;
            nf = agent.pingPongFacing ?? nf;
            ns = "standing";
          } else if (agent.status === "working") {
            if (
              agent.interactionTarget === "phone_booth" &&
              agent.phoneBoothStage !== "receiver"
            ) {
              const nextPhoneBoothRoute = resolvePhoneBoothRoute(
                phoneBoothItem,
                nx,
                ny,
              );
              return {
                ...agent,
                x: nx,
                y: ny,
                targetX: nextPhoneBoothRoute.targetX,
                targetY: nextPhoneBoothRoute.targetY,
                path: astar(
                  nx,
                  ny,
                  nextPhoneBoothRoute.targetX,
                  nextPhoneBoothRoute.targetY,
                  grid,
                ),
                facing: nextPhoneBoothRoute.facing,
                state: "walking" as const,
                phoneBoothStage: nextPhoneBoothRoute.stage,
                frame: agent.frame + 1,
              };
            }
            if (
              agent.interactionTarget === "server_room" &&
              agent.serverRoomStage !== "terminal"
            ) {
              const nextServerRoomRoute = resolveServerRoomRoute(nx, ny);
              return {
                ...agent,
                x: nx,
                y: ny,
                targetX: nextServerRoomRoute.targetX,
                targetY: nextServerRoomRoute.targetY,
                path: astar(
                  nx,
                  ny,
                  nextServerRoomRoute.targetX,
                  nextServerRoomRoute.targetY,
                  grid,
                ),
                facing: nextServerRoomRoute.facing,
                state: "walking" as const,
                serverRoomStage: nextServerRoomRoute.stage,
                frame: agent.frame + 1,
              };
            }
            if (
              agent.interactionTarget === "gym" &&
              agent.gymStage !== "workout"
            ) {
              const gymIdx = gymByAgentRef.current.get(agent.id) ?? 0;
              const workoutTarget =
                gymWorkoutLocations[gymIdx] ?? GYM_DEFAULT_TARGET;
              const nextGymRoute = resolveGymRoute(nx, ny, workoutTarget);
              return {
                ...agent,
                x: nx,
                y: ny,
                targetX: nextGymRoute.targetX,
                targetY: nextGymRoute.targetY,
                path: astar(
                  nx,
                  ny,
                  nextGymRoute.targetX,
                  nextGymRoute.targetY,
                  grid,
                ),
                facing: nextGymRoute.facing,
                state: "walking" as const,
                gymStage: nextGymRoute.stage,
                frame: agent.frame + 1,
              };
            }
            if (
              agent.interactionTarget === "qa_lab" &&
              agent.qaLabStage !== "station"
            ) {
              const qaIdx = qaByAgentRef.current.get(agent.id) ?? 0;
              const qaTarget = qaLabStations[qaIdx] ?? {
                ...QA_LAB_DEFAULT_TARGET,
                stationType: "console" as const,
              };
              const nextQaLabRoute = resolveQaLabRoute(nx, ny, qaTarget);
              return {
                ...agent,
                x: nx,
                y: ny,
                targetX: nextQaLabRoute.targetX,
                targetY: nextQaLabRoute.targetY,
                path: astar(
                  nx,
                  ny,
                  nextQaLabRoute.targetX,
                  nextQaLabRoute.targetY,
                  grid,
                ),
                facing: nextQaLabRoute.facing,
                state: "walking" as const,
                qaLabStage: nextQaLabRoute.stage,
                qaLabStationType: qaTarget.stationType,
                frame: agent.frame + 1,
              };
            }
            ns =
              agent.interactionTarget === "phone_booth"
                ? "standing"
                : agent.interactionTarget === "server_room"
                  ? "standing"
                  : agent.interactionTarget === "gym"
                    ? "working_out"
                    : agent.interactionTarget === "qa_lab"
                      ? "standing"
                      : "sitting";
            if (agent.interactionTarget === "phone_booth") {
              nf = agent.facing;
            } else if (agent.interactionTarget === "server_room") {
              nf = SERVER_ROOM_TARGET.facing;
            } else if (agent.interactionTarget === "gym") {
              nf = agent.facing;
            } else if (agent.interactionTarget === "qa_lab") {
              nf = agent.facing;
            } else if (agent.interactionTarget === "meeting_room") {
              nf = agent.facing;
            }
          } else if (agent.status === "error") {
            ns = "standing";
          } else {
            // New Idea 9: away state — if idle for > AWAY_THRESHOLD_MS, send to nearest couch.
            const lastSeen = lastSeenByAgentId[agent.id] ?? 0;
            const isAway = lastSeen > 0 && now - lastSeen > AWAY_THRESHOLD_MS;
            if (isAway && agent.state !== "away") {
              if (awayFurniture.length > 0) {
                const f =
                  awayFurniture[
                    Math.floor(Math.random() * awayFurniture.length)
                  ];
                const tx = Math.max(
                  SNAP_GRID,
                  Math.min(
                    CANVAS_W - SNAP_GRID,
                    Math.round((f.x + 20) / SNAP_GRID) * SNAP_GRID,
                  ),
                );
                const ty = Math.max(
                  SNAP_GRID,
                  Math.min(
                    CANVAS_H - SNAP_GRID,
                    Math.round((f.y + 20) / SNAP_GRID) * SNAP_GRID,
                  ),
                );
                return {
                  ...agent,
                  x: nx,
                  y: ny,
                  targetX: tx,
                  targetY: ty,
                  path: astar(nx, ny, tx, ty, grid),
                  state: "walking" as const,
                  frame: agent.frame + 1,
                };
              }
            }
            ns = isAway ? ("away" as const) : "standing";
            if (Math.random() < 0.005) {
              // Idea 6: 15% chance to walk to a social furniture item instead of a random roam point.
              let target: { x: number; y: number } | null = null;
              const socialCandidates = isRemoteOfficeAgentId(agent.id)
                ? []
                : socialFurniture;
              if (socialCandidates.length > 0 && Math.random() < 0.15) {
                const f =
                  socialCandidates[
                    Math.floor(Math.random() * socialCandidates.length)
                  ];
                // Aim for a cell adjacent to the furniture item.
                const offsets = [
                  { dx: 1, dy: 0 },
                  { dx: -1, dy: 0 },
                  { dx: 0, dy: 1 },
                  { dx: 0, dy: -1 },
                ];
                const off = offsets[Math.floor(Math.random() * offsets.length)];
                const tx =
                  Math.round((f.x + off.dx * 30) / SNAP_GRID) * SNAP_GRID;
                const ty =
                  Math.round((f.y + off.dy * 30) / SNAP_GRID) * SNAP_GRID;
                target = isRemoteOfficeAgentId(agent.id)
                  ? clampPointToZone(tx, ty, REMOTE_OFFICE_ZONE)
                  : {
                      x: Math.max(
                        SNAP_GRID,
                        Math.min(CANVAS_W - SNAP_GRID, tx),
                      ),
                      y: Math.max(
                        SNAP_GRID,
                        Math.min(CANVAS_H - SNAP_GRID, ty),
                      ),
                    };
              }
              if (!target) {
                target = pickRoamPoint(agent.id);
              }
              return {
                ...agent,
                x: nx,
                y: ny,
                targetX: target.x,
                targetY: target.y,
                path: astar(nx, ny, target.x, target.y, grid),
                state: "walking" as const,
                frame: agent.frame + 1,
              };
            }
          }
        }
      }

      if ((danceUntilByAgentId[agent.id] ?? 0) > now && ns !== "away") {
        ns = "dancing";
        npath = [];
      }

      return {
        ...agent,
        x: nx,
        y: ny,
        facing: nf,
        state: ns,
        path: npath,
        frame: agent.frame + 1,
      };
    });

    // Collision bump — when agents overlap, stop them briefly and reroute them
    // in different directions without the old hard shove.
    const movedWithCollisions = applyAgentCollisionBumps({ agents: moved, now });

    renderAgentsRef.current = movedWithCollisions;
    const renderAgentLookup = renderAgentLookupRef.current;
    renderAgentLookup.clear();
    for (const agent of movedWithCollisions) {
      renderAgentLookup.set(agent.id, agent);
    }
  };

  return {
    renderAgentsRef,
    renderAgentLookupRef,
    tick,
    deskByAgentRef,
    planPath,
  };
}

// ============================================================
// NEW IDEA 2 — CAMERA PRESETS
// ============================================================

const AWAY_THRESHOLD_MS = 15 * 60 * 1000;
const COMPACT_AGENT_BADGE_LIMIT = 6;

const estimatePhoneSpeechDurationMs = (
  text: string | null | undefined,
): number => {
  const normalized = text?.trim() ?? "";
  if (!normalized) return 5_000;
  const wordCount = normalized.split(/\s+/).filter(Boolean).length;
  return Math.max(5_000, Math.min(12_000, 1_800 + wordCount * 380));
};

const getAgentInitials = (name: string | null | undefined): string => {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
};

const buildInitialFurnitureLayout = (
  storageNamespace: string,
  layoutPreset: OfficeLayoutPreset,
): FurnitureItem[] =>
  ensureOfficeKanbanBoard(
    ensureOfficeJukebox(
      ensureOfficeMusalla(
        ensureOfficeQaLab(
          ensureOfficeGymRoom(
            ensureOfficeServerRoom(
              ensureOfficePhoneBooth(
                ensureOfficeAtm(
                  ensureOfficePingPongTable(
                    loadFurniture(storageNamespace) ?? materializeDefaults(layoutPreset),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

export function RetroOffice3D({
  agents,
  officeCenterSignal = 0,
  animationState = null,
  readOnly = false,
  storageNamespace = "default",
  layoutPreset = "office",
  deskAssignmentByDeskUid = EMPTY_STRING_RECORD,
  cleaningCues = EMPTY_CLEANING_CUES,
  deskHoldByAgentId = EMPTY_BOOLEAN_RECORD,
  gymHoldByAgentId = EMPTY_BOOLEAN_RECORD,
  githubReviewAgentId = null,
  phoneBoothAgentId = null,
  phoneCallScenario = null,
  qaHoldByAgentId = EMPTY_BOOLEAN_RECORD,
  qaTestingAgentId = null,
  standupMeeting = null,
  standupAutoOpenBoard = true,
  monitorAgentId = null,
  monitorByAgentId = EMPTY_MONITOR_MAP,
  githubSkill = null,
  taskManagerEnabled = false,
  soundclawEnabled = false,
  officeTitle = "Stack Headquarters",
  remoteOfficeEnabled = false,
  remoteOfficeSourceKind = "presence_endpoint",
  remoteOfficeLabel = "Remote Office",
  remoteOfficePresenceUrl = "",
  remoteOfficeGatewayUrl = "",
  remoteOfficeStatusText = "Remote office disabled.",
  remoteLayoutSnapshot = null,
  voiceRepliesVoiceId = null,
  voiceRepliesSpeed = 1,
  onOpenSettings,
  floorNavOpen = false,
  onToggleFloorNav,
  atmAnalytics = null,
  feedEvents = EMPTY_FEED_EVENTS,
  gatewayStatus = "disconnected",
  activeAdapterType = "openclaw",
  runCountByAgentId = EMPTY_NUMBER_RECORD,
  lastSeenByAgentId = EMPTY_NUMBER_RECORD,
  streamingTextByAgentId = {},
  onStandupArrivalsChange,
  onStandupStartRequested,
  standupBoardOpen = false,
  onStandupBoardOpenChange,
  activeKanbanUid = null,
  onActiveKanbanUidChange,
  activeAtmUid = null,
  onActiveAtmUidChange,
  atmImmersiveReady = false,
  monitorImmersiveReady = false,
  onMonitorSelect,
  onAgentChatSelect,
  onAddAgent,
  onAgentEdit,
  onAgentDelete,
  onDeskAssignmentChange,
  onDeskAssignmentsReset,
  onGithubReviewDismiss,
  onPhoneBoothUserCall,
  onPhoneCallComplete,
  onPhoneCallSpeak,
  userVoiceCallActive = false,
  onQaLabDismiss,
  onOpenGithubSkillSetup,
  onJukeboxInteract,
  onKanbanInteract,
  taskBoardCardsByStatus = {
    todo: [],
    in_progress: [],
    blocked: [],
    review: [],
    done: [],
  },
}: {
  agents: OfficeAgent[];
  officeCenterSignal?: number;
  animationState?: Pick<
    OfficeAnimationState,
    | "cleaningCues"
    | "danceUntilByAgentId"
    | "deskHoldByAgentId"
    | "githubHoldByAgentId"
    | "gymHoldByAgentId"
    | "phoneBoothHoldByAgentId"
    | "qaHoldByAgentId"
    | "jukeboxHoldByAgentId"
  > | null;
  readOnly?: boolean;
  storageNamespace?: string;
  layoutPreset?: OfficeLayoutPreset;
  deskAssignmentByDeskUid?: Record<string, string>;
  cleaningCues?: OfficeCleaningCue[];
  deskHoldByAgentId?: Record<string, boolean>;
  gymHoldByAgentId?: Record<string, boolean>;
  githubReviewAgentId?: string | null;
  phoneBoothAgentId?: string | null;
  phoneCallScenario?: MockPhoneCallScenario | null;
  qaHoldByAgentId?: Record<string, boolean>;
  qaTestingAgentId?: string | null;
  standupMeeting?: StandupMeeting | null;
  standupAutoOpenBoard?: boolean;
  monitorAgentId?: string | null;
  monitorByAgentId?: OfficeDeskMonitorMap;
  githubSkill?: SkillStatusEntry | null;
  taskManagerEnabled?: boolean;
  soundclawEnabled?: boolean;
  officeTitle?: string;
  remoteOfficeEnabled?: boolean;
  remoteOfficeSourceKind?: "presence_endpoint" | "openclaw_gateway";
  remoteOfficeLabel?: string;
  remoteOfficePresenceUrl?: string;
  remoteOfficeGatewayUrl?: string;
  remoteOfficeStatusText?: string;
  remoteLayoutSnapshot?: OfficeLayoutSnapshot | null;
  voiceRepliesVoiceId?: string | null;
  voiceRepliesSpeed?: number;
  /** Opens the studio settings modal, which the parent screen renders. */
  onOpenSettings?: () => void;
  floorNavOpen?: boolean;
  onToggleFloorNav?: () => void;
  atmAnalytics?: OfficeUsageAnalyticsParams | null;
  feedEvents?: FeedEvent[];
  gatewayStatus?: string;
  activeAdapterType?: StudioGatewayAdapterType;
  runCountByAgentId?: Record<string, number>;
  lastSeenByAgentId?: Record<string, number>;
  streamingTextByAgentId?: Record<string, string | null>;
  onStandupArrivalsChange?: (arrivedAgentIds: string[]) => void;
  onStandupStartRequested?: () => void;
  /**
   * Standup board takeover state, lifted to the parent screen so the
   * immersive overlay renders outside the 3D component. The auto-open
   * flow (camera preset + timers) still lives here and drives the state
   * through onStandupBoardOpenChange.
   */
  standupBoardOpen?: boolean;
  onStandupBoardOpenChange?: (open: boolean) => void;
  /**
   * Uid of the kanban board furniture item whose takeover is open, lifted
   * to the parent screen. Canvas clicks set it via onActiveKanbanUidChange;
   * the parent renders the immersive board while this is non-null.
   */
  activeKanbanUid?: string | null;
  onActiveKanbanUidChange?: (uid: string | null) => void;
  /**
   * Uid of the ATM furniture item whose takeover is open, lifted to the
   * parent screen like the kanban board. Canvas clicks set it via
   * onActiveAtmUidChange; the parent renders the immersive analytics
   * screen once atmImmersiveReady flips.
   */
  activeAtmUid?: string | null;
  onActiveAtmUidChange?: (uid: string | null) => void;
  /**
   * Camera-settle gates for the ATM and monitor takeovers, owned by the
   * parent screen (a short delay after the focus target changes so the
   * canvas camera can fly in before the fullscreen overlay appears).
   * This component only uses them to suppress its own chrome while a
   * takeover is visible; the overlays themselves render in the parent.
   */
  atmImmersiveReady?: boolean;
  monitorImmersiveReady?: boolean;
  onMonitorSelect?: (agentId: string | null) => void;
  onAgentChatSelect?: (agentId: string) => void;
  onAddAgent?: () => void;
  onAgentEdit?: (agentId: string) => void;
  onAgentDelete?: (agentId: string) => void;
  onDeskAssignmentChange?: (deskUid: string, agentId: string | null) => void;
  onDeskAssignmentsReset?: (deskUids: string[]) => void;
  onGithubReviewDismiss?: () => void;
  /**
   * Clicking the phone booth outside edit mode asks the parent screen to
   * open the user voice-call room; the parent resolves the call agent and
   * renders the takeover.
   */
  onPhoneBoothUserCall?: () => void;
  onPhoneCallComplete?: (agentId: string) => void;
  onPhoneCallSpeak?: (payload: {
    agentId: string;
    requestKey: string;
    scenario: MockPhoneCallScenario;
  }) => void;
  /** True while the parent's user voice-call takeover is open (hides chrome). */
  userVoiceCallActive?: boolean;
  onQaLabDismiss?: () => void;
  onOpenGithubSkillSetup?: () => void;
  onJukeboxInteract?: () => void;
  onKanbanInteract?: () => void;
  /** Card counts feed the in-scene kanban board display. */
  taskBoardCardsByStatus?: Record<TaskBoardStatus, TaskBoardCard[]>;
}) {
  const resolvedCleaningCues = animationState?.cleaningCues ?? cleaningCues;
  const resolvedDanceUntilByAgentId =
    animationState?.danceUntilByAgentId ?? EMPTY_NUMBER_RECORD;
  const kanbanDeskTaskCount = useMemo(
    () =>
      Object.entries(taskBoardCardsByStatus).reduce(
        (total, [status, cards]) =>
          status === "done" ? total : total + cards.length,
        0,
      ),
    [taskBoardCardsByStatus],
  );
  const resolvedDeskHoldByAgentId =
    animationState?.deskHoldByAgentId ?? deskHoldByAgentId;
  const resolvedGymHoldByAgentId =
    animationState?.gymHoldByAgentId ?? gymHoldByAgentId;
  const resolvedPhoneBoothHoldByAgentId =
    animationState?.phoneBoothHoldByAgentId ?? EMPTY_BOOLEAN_RECORD;
  const resolvedQaHoldByAgentId =
    animationState?.qaHoldByAgentId ?? qaHoldByAgentId;
  const resolvedGithubReviewByAgentId =
    animationState?.githubHoldByAgentId ??
    (githubReviewAgentId
      ? { [githubReviewAgentId]: true }
      : EMPTY_BOOLEAN_RECORD);
  const resolvedJukeboxHoldByAgentId =
    animationState?.jukeboxHoldByAgentId ?? EMPTY_BOOLEAN_RECORD;
  const isJukeboxActive = Object.values(resolvedJukeboxHoldByAgentId).some(
    Boolean,
  );

  const [furniture, setFurniture] = useState<FurnitureItem[]>(() =>
    buildInitialFurnitureLayout(storageNamespace, layoutPreset).filter(
      (item) => !isRetiredPingPongLamp(item),
    ),
  );
  const defaultRemoteLayoutFurniture = useMemo(
    () =>
      remoteOfficeEnabled
        ? projectFurnitureIntoRemoteOfficeZone({
            furniture: furniture.filter((item) => !isRetiredPingPongLamp(item)),
            sourceWidth: LOCAL_OFFICE_CANVAS_WIDTH,
            sourceHeight: LOCAL_OFFICE_CANVAS_HEIGHT,
          })
        : EMPTY_FURNITURE_ITEMS,
    [furniture, remoteOfficeEnabled],
  );
  const remoteLayoutFurniture = useMemo(
    () =>
      !remoteOfficeEnabled
        ? EMPTY_FURNITURE_ITEMS
        : remoteLayoutSnapshot
          ? projectFurnitureIntoRemoteOfficeZone({
              furniture: remoteLayoutSnapshot.furniture,
              sourceWidth: remoteLayoutSnapshot.width,
              sourceHeight: remoteLayoutSnapshot.height,
            })
          : defaultRemoteLayoutFurniture,
    [defaultRemoteLayoutFurniture, remoteLayoutSnapshot, remoteOfficeEnabled],
  );
  useEffect(() => {
    setFurniture(
      buildInitialFurnitureLayout(storageNamespace, layoutPreset).filter(
        (item) => !isRetiredPingPongLamp(item),
      ),
    );
    setSelectedUid(null);
    setDeskActionUid(null);
    setDeskAssignPickerOpen(false);
    setDrag({ kind: "idle" });
    setGhostPos(null);
    setWallDrawStart(null);
  }, [layoutPreset, storageNamespace]);
  const [editMode, setEditMode] = useState(false);
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [hoverUid, setHoverUid] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState>({ kind: "idle" });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [ghostPos, setGhostPos] = useState<[number, number, number] | null>(
    null,
  );
  const [wallDrawStart, setWallDrawStart] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [spaceDragging, setSpaceDragging] = useState(false);
  // Standup board + kanban takeover state is lifted to the parent screen
  // (the immersive overlays render there); these wrappers keep the many
  // internal call sites reading like local setters.
  const setStandupBoardOpen = useCallback(
    (open: boolean) => {
      onStandupBoardOpenChange?.(open);
    },
    [onStandupBoardOpenChange],
  );
  const setActiveKanbanUid = useCallback(
    (uid: string | null) => {
      onActiveKanbanUidChange?.(uid);
    },
    [onActiveKanbanUidChange],
  );
  const [agentRosterOpen, setAgentRosterOpen] = useState(false);
  const autoOpenedStandupIdRef = useRef<string | null>(null);
  // Idea 1 (original): hovered agent for tooltip overlay.
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null);
  const [renderAgentUiById, setRenderAgentUiById] = useState<
    Record<string, RenderAgentUiSnapshot>
  >({});
  // New Idea 1: right-click context menu.
  const [contextMenu, setContextMenu] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [deskActionUid, setDeskActionUid] = useState<string | null>(null);
  const [deskAssignPickerOpen, setDeskAssignPickerOpen] = useState(false);
  // New Idea 3: speech bubble agent IDs.
  const [speechAgentIds, setSpeechAgentIds] = useState<Set<string>>(new Set());
  const statusFeedEvents = useMemo(
    () => feedEvents.filter((event) => event.kind !== "reply"),
    [feedEvents],
  );
  const { speechTextByAgentId, speechImageUrlByAgentId } = useMemo(() => {
    const texts: Record<string, string> = {};
    const images: Record<string, string> = {};
    for (const event of feedEvents) {
      const text = event.text.trim();
      if (event.kind !== "reply" || !text || texts[event.id]) continue;
      const { cleanText, imageUrl } = extractSpeechImage(text, event.id);
      texts[event.id] = cleanText;
      if (imageUrl) images[event.id] = imageUrl;
    }
    return { speechTextByAgentId: texts, speechImageUrlByAgentId: images };
  }, [feedEvents]);
  const standupSpeechTextByAgentId = useMemo(() => {
    if (!standupMeeting || standupMeeting.phase !== "in_progress") return {};
    const currentCard =
      standupMeeting.cards.find(
        (card) => card.agentId === standupMeeting.currentSpeakerAgentId,
      ) ?? null;
    if (!currentCard) return {};
    return { [currentCard.agentId]: currentCard.speech };
  }, [standupMeeting]);
  const suppressSceneSpeechBubbles =
    standupMeeting?.phase === "gathering" ||
    standupMeeting?.phase === "in_progress";
  // New Idea 2: camera preset target ref (shared into Canvas).
  const cameraPresetRef = useRef<{
    pos: [number, number, number];
    target: [number, number, number];
    zoom?: number;
  } | null>(null);
  const LOCAL_CAMERA_TARGET = useMemo(
    () =>
      toWorld(LOCAL_OFFICE_CANVAS_WIDTH / 2, LOCAL_OFFICE_CANVAS_HEIGHT / 2),
    [],
  );
  const CAM_POS = useMemo<[number, number, number]>(() => {
    if (remoteOfficeEnabled) return DISTRICT_CAMERA_POSITION;
    return [
      LOCAL_CAMERA_TARGET[0] +
        (DISTRICT_CAMERA_POSITION[0] - DISTRICT_CAMERA_TARGET[0]),
      LOCAL_CAMERA_TARGET[1] +
        (DISTRICT_CAMERA_POSITION[1] - DISTRICT_CAMERA_TARGET[1]),
      LOCAL_CAMERA_TARGET[2] +
        (DISTRICT_CAMERA_POSITION[2] - DISTRICT_CAMERA_TARGET[2]),
    ];
  }, [LOCAL_CAMERA_TARGET, remoteOfficeEnabled]);
  const cameraTarget = remoteOfficeEnabled
    ? DISTRICT_CAMERA_TARGET
    : LOCAL_CAMERA_TARGET;
  const cameraZoom = remoteOfficeEnabled ? DISTRICT_CAMERA_ZOOM : 56;
  const overviewPreset = useMemo(
    () => ({ pos: CAM_POS, target: cameraTarget, zoom: cameraZoom }),
    [CAM_POS, cameraTarget, cameraZoom]
  );
  const canvasResetKey = useMemo(
    () =>
      [
        remoteOfficeEnabled ? "remote" : "local",
        gatewayStatus ?? "unknown",
        String(agents.length),
        String(officeCenterSignal),
      ].join(":"),
    [agents.length, gatewayStatus, officeCenterSignal, remoteOfficeEnabled],
  );
  // New Idea 7: heatmap mode.
  const [heatmapMode, setHeatmapMode] = useState(false);
  const [trailMode, setTrailMode] = useState(false);
  const heatGridRef = useRef<Uint16Array | null>(null);
  // E3 Idea 1: mood emoji reactions above agent chips.
  const [moodByAgentId, setMoodByAgentId] = useState<
    Record<string, { emoji: string; ts: number }>
  >({});
  const [janitorActors, setJanitorActors] = useState<JanitorActor[]>([]);
  const seenCleaningCueIdsRef = useRef<Set<string>>(new Set());
  // E3 Idea 3: spotlight.
  const [spotlightAgentId, setSpotlightAgentId] = useState<string | null>(null);
  const [officeMenuOpen, setOfficeMenuOpen] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orbitRef = useRef<any>(null);
  // Follow cam: which agent to trail with a third-person perspective camera.
  const [followAgentId, setFollowAgentId] = useState<string | null>(null);
  const followAgentIdRef = useRef<string | null>(null);
  const prevMonitorAgentIdRef = useRef<string | null>(null);
  const prevAtmUidRef = useRef<string | null>(null);
  const prevKanbanUidRef = useRef<string | null>(null);
  const prevPhoneBoothViewRef = useRef<string | null>(null);
  const prevGithubViewRef = useRef<string | null>(null);
  const prevQaViewRef = useRef<string | null>(null);
  // ATM takeover state is lifted to the parent screen like the kanban
  // board; this wrapper keeps the many internal call sites reading like a
  // local setter. The monitor/ATM ready gates arrive as props.
  const setActiveAtmUid = useCallback(
    (uid: string | null) => {
      onActiveAtmUidChange?.(uid);
    },
    [onActiveAtmUidChange],
  );
  const [phoneBoothCommandArrived, setPhoneBoothCommandArrived] =
    useState(false);
  const [phoneBoothImmersiveReady, setPhoneBoothImmersiveReady] =
    useState(false);
  const [phoneBoothDoorOpen, setPhoneBoothDoorOpen] = useState(false);
  const [phoneCallStep, setPhoneCallStep] = useState<PhoneCallStep>("dialing");
  const [dialedDigits, setDialedDigits] = useState("");
  const activePhoneCallFlowKeyRef = useRef<string | null>(null);
  const boothAudioCtxRef = useRef<AudioContext | null>(null);
  const effectivePhoneBoothAgentIdRef = useRef<string | null>(null);
  const effectivePhoneCallScenarioRef = useRef<MockPhoneCallScenario | null>(
    null,
  );
  const phoneBoothAgentIdRef = useRef<string | null>(null);
  const onPhoneCallSpeakRef = useRef(onPhoneCallSpeak);
  const onPhoneCallCompleteRef = useRef(onPhoneCallComplete);
  const onStandupArrivalsChangeRef = useRef(onStandupArrivalsChange);
  const lastStandupArrivalKeyRef = useRef<string | null>(null);
  const [activeGithubTerminalUid, setActiveGithubTerminalUid] = useState<
    string | null
  >(null);
  const [activeQaTerminalUid, setActiveQaTerminalUid] = useState<string | null>(
    null,
  );
  const [githubImmersiveReady, setGithubImmersiveReady] = useState(false);
  const [qaImmersiveReady, setQaImmersiveReady] = useState(false);

  useEffect(() => {
    markAtmMigrationApplied(storageNamespace);
  }, [storageNamespace]);

  useEffect(() => {
    markPhoneBoothMigrationApplied(storageNamespace);
  }, [storageNamespace]);

  useEffect(() => {
    markServerRoomMigrationApplied(storageNamespace);
  }, [storageNamespace]);

  useEffect(() => {
    markGymRoomMigrationApplied(storageNamespace);
  }, [storageNamespace]);

  useEffect(() => {
    markQaLabMigrationApplied(storageNamespace);
  }, [storageNamespace]);

  useEffect(() => {
    followAgentIdRef.current = followAgentId;
  }, [followAgentId]);

  // Derive per-agent colors from the agents prop (stable, no state needed).
  const agentColorMap = useMemo(
    () =>
      new Map(
        [...agents, ...janitorActors].map((actor) => [actor.id, actor.color]),
      ),
    [agents, janitorActors],
  );

  const deskItems = useMemo(
    () => furniture.filter((item) => item.type === "desk_cubicle"),
    [furniture],
  );
  const deskLocations = useMemo(() => getDeskLocations(furniture), [furniture]);
  const assignedDeskIndexByAgentId = useMemo(() => {
    const next: Record<string, number> = {};
    deskItems.forEach((item, index) => {
      const agentId = deskAssignmentByDeskUid[item._uid];
      if (!agentId) return;
      next[agentId] = index;
    });
    return next;
  }, [deskAssignmentByDeskUid, deskItems]);
  const janitorCleaningStops = useMemo(
    () => getJanitorCleaningStops(furniture),
    [furniture],
  );
  const gymWorkoutLocations = useMemo(
    () => getGymWorkoutLocations(furniture),
    [furniture],
  );
  const qaLabStations = useMemo(() => getQaLabStations(furniture), [furniture]);
  const meetingSeatLocations = useMemo(
    () => getMeetingSeatLocations(furniture),
    [furniture],
  );

  // Keep a stable ref to furniture so the tick callback can read it without
  // being recreated every time furniture changes.
  const furnitureRef = useRef<FurnitureItem[]>(furniture);
  useEffect(() => {
    furnitureRef.current = furniture;
  }, [furniture]);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      const now = Date.now();
      setJanitorActors((previous) => {
        const next = pruneExpiredJanitorActors(previous, now);
        return next.length === previous.length ? previous : next;
      });
    }, 1000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    if (resolvedCleaningCues.length === 0) return;
    const unseenCues = resolvedCleaningCues.filter(
      (cue) => !seenCleaningCueIdsRef.current.has(cue.id),
    );
    if (unseenCues.length === 0) return;
    for (const cue of unseenCues) {
      seenCleaningCueIdsRef.current.add(cue.id);
    }
    const maxSeenCueIds = Math.max(resolvedCleaningCues.length * 4, 24);
    while (seenCleaningCueIdsRef.current.size > maxSeenCueIds) {
      const oldestCueId = seenCleaningCueIdsRef.current.values().next().value;
      if (!oldestCueId) break;
      seenCleaningCueIdsRef.current.delete(oldestCueId);
    }
    const spawnedActors = unseenCues.flatMap((cue) =>
      buildJanitorActorsForCue(cue, janitorCleaningStops),
    );
    if (spawnedActors.length === 0) return;
    setJanitorActors((previous) => {
      const now = Date.now();
      return [...pruneExpiredJanitorActors(previous, now), ...spawnedActors];
    });
  }, [janitorCleaningStops, resolvedCleaningCues]);

  const sceneAgents = useMemo<SceneActor[]>(
    () => [...agents, ...janitorActors],
    [agents, janitorActors],
  );

  const {
    renderAgentsRef,
    renderAgentLookupRef,
    tick,
    deskByAgentRef,
    planPath,
  } = useAgentTick(
    sceneAgents,
    deskLocations,
    assignedDeskIndexByAgentId,
    gymWorkoutLocations,
    qaLabStations,
    meetingSeatLocations,
    furnitureRef,
    lastSeenByAgentId,
    resolvedDeskHoldByAgentId,
    resolvedDanceUntilByAgentId,
    resolvedGymHoldByAgentId,
    resolvedPhoneBoothHoldByAgentId,
    resolvedQaHoldByAgentId,
    resolvedGithubReviewByAgentId,
    standupMeeting,
  );
  useEffect(() => {
    const syncRenderAgentUi = () => {
      const next: Record<string, RenderAgentUiSnapshot> = {};
      for (const agent of renderAgentsRef.current) {
        next[agent.id] = {
          state: agent.state,
          status: agent.status,
        };
      }
      setRenderAgentUiById(next);
    };

    syncRenderAgentUi();
    const timer = window.setInterval(syncRenderAgentUi, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, [renderAgentsRef]);
  const activeMonitor = monitorAgentId
    ? (monitorByAgentId[monitorAgentId] ?? null)
    : null;
  const agentStatusLookup = useMemo(
    () =>
      agents.reduce<Record<string, { isError: boolean; working: boolean }>>(
        (acc, agent) => {
          const renderAgent = renderAgentUiById[agent.id];
          acc[agent.id] = {
            isError:
              renderAgent?.status === "error" || agent.status === "error",
            working:
              renderAgent?.state === "sitting" ||
              renderAgent?.state === "dancing" ||
              renderAgent?.status === "working" ||
              agent.status === "working",
          };
          return acc;
        },
        {},
      ),
    [agents, renderAgentUiById],
  );
  const hoveredAgent = useMemo(
    () =>
      hoveredAgentId
        ? (agents.find((agent) => agent.id === hoveredAgentId) ?? null)
        : null,
    [agents, hoveredAgentId],
  );
  const hoveredAgentStatus = hoveredAgentId
    ? (agentStatusLookup[hoveredAgentId] ?? null)
    : null;
  const handleAgentHover = useCallback((agentId: string) => {
    setHoveredAgentId(agentId);
  }, []);
  const handleAgentUnhover = useCallback(() => {
    setHoveredAgentId(null);
  }, []);
  const handleAgentClick = useCallback(
    (agentId: string) => {
      const agent = renderAgentLookupRef.current.get(agentId);
      if (!agent || !orbitRef.current) return;
      const [wx, , wz] = toWorld(agent.x, agent.y);
      orbitRef.current.target.set(wx, 0, wz);
      orbitRef.current.update();
      onAgentChatSelect?.(agentId);
    },
    [onAgentChatSelect, renderAgentLookupRef],
  );
  const handleAgentContextMenu = useCallback(
    (agentId: string, x: number, y: number) => {
      if (isRemoteOfficeAgentId(agentId)) return;
      setContextMenu({ id: agentId, x, y });
    },
    [],
  );
  const monitorImmersive = Boolean(activeMonitor && monitorImmersiveReady);
  const serverTerminal = useMemo(
    () => furniture.find((item) => item.type === "server_terminal") ?? null,
    [furniture],
  );
  const qaTerminal = useMemo(
    () => furniture.find((item) => item.type === "qa_terminal") ?? null,
    [furniture],
  );
  const wallItems = useMemo(
    () => furniture.filter((item) => item.type === "wall"),
    [furniture],
  );
  const chairItems = useMemo(
    () => furniture.filter((item) => item.type === "chair"),
    [furniture],
  );
  const activeAtm = useMemo(
    () =>
      activeAtmUid
        ? (furniture.find(
            (item) => item._uid === activeAtmUid && item.type === "atm",
          ) ?? null)
        : null,
    [activeAtmUid, furniture],
  );
  const activeKanbanBoard = useMemo(
    () =>
      activeKanbanUid
        ? (furniture.find(
            (item) =>
              item._uid === activeKanbanUid && item.type === "kanban_board",
          ) ?? null)
        : null,
    [activeKanbanUid, furniture],
  );
  const kanbanBoardItem = useMemo(
    () => furniture.find((item) => item.type === "kanban_board") ?? null,
    [furniture],
  );
  const atmImmersive = Boolean(activeAtm && atmImmersiveReady);
  const activePhoneBooth = useMemo(
    () => furniture.find((item) => item.type === "phone_booth") ?? null,
    [furniture],
  );
  // The booth's screen takeover now belongs to the agent-directive call path
  // only; user clicks on the booth open the parent's voice-call room instead.
  const effectivePhoneCallScenario = phoneCallScenario;
  const effectivePhoneBoothAgentId = phoneBoothAgentId;
  const phoneBoothViewActive = Boolean(
    phoneBoothAgentId && phoneBoothCommandArrived,
  );
  const activePhoneCallFlowKey = useMemo(() => {
    if (!effectivePhoneBoothAgentId || !effectivePhoneCallScenario) return null;
    return [
      effectivePhoneBoothAgentId,
      effectivePhoneCallScenario.dialNumber,
      effectivePhoneCallScenario.spokenText ?? "",
      effectivePhoneCallScenario.recipientReply ?? "",
    ].join("|");
  }, [effectivePhoneBoothAgentId, effectivePhoneCallScenario]);
  const phoneBoothImmersive = Boolean(
    activePhoneBooth &&
    effectivePhoneBoothAgentId &&
    effectivePhoneCallScenario &&
    phoneBoothViewActive &&
    phoneBoothImmersiveReady,
  );
  const meetingTable = useMemo(
    () =>
      furniture.find(
        (item) =>
          item.type === "round_table" &&
          item.x >= 0 &&
          item.x <= 290 &&
          item.y >= 0 &&
          item.y <= 235,
      ) ?? null,
    [furniture],
  );
  const activeGithubTerminal = useMemo(
    () =>
      activeGithubTerminalUid
        ? (furniture.find(
            (item) =>
              item._uid === activeGithubTerminalUid &&
              item.type === "server_terminal",
          ) ?? null)
        : serverTerminal,
    [activeGithubTerminalUid, furniture, serverTerminal],
  );
  const activeQaTerminal = useMemo(
    () =>
      activeQaTerminalUid
        ? (furniture.find(
            (item) =>
              item._uid === activeQaTerminalUid && item.type === "qa_terminal",
          ) ?? null)
        : qaTerminal,
    [activeQaTerminalUid, furniture, qaTerminal],
  );
  const [githubCommandArrived, setGithubCommandArrived] = useState(false);
  const [qaCommandArrived, setQaCommandArrived] = useState(false);
  const githubImmersive =
    Boolean(
      activeGithubTerminal &&
      (activeGithubTerminalUid ||
        (githubReviewAgentId && githubCommandArrived)),
    ) && githubImmersiveReady;
  const qaImmersive =
    Boolean(
      activeQaTerminal &&
      (activeQaTerminalUid || (qaTestingAgentId && qaCommandArrived)),
    ) && qaImmersiveReady;
  const standupImmersive = Boolean(standupBoardOpen && standupMeeting);
  const kanbanImmersive = Boolean(activeKanbanBoard);
  const immersiveOverlayActive =
    monitorImmersive ||
    atmImmersive ||
    phoneBoothImmersive ||
    userVoiceCallActive ||
    githubImmersive ||
    qaImmersive ||
    standupImmersive ||
    kanbanImmersive;
  const compactRosterAgents = useMemo(
    () => agents.slice(0, COMPACT_AGENT_BADGE_LIMIT),
    [agents],
  );
  const hiddenAgentCount = Math.max(
    0,
    agents.length - compactRosterAgents.length,
  );
  const standupActive =
    standupMeeting?.phase === "gathering" ||
    standupMeeting?.phase === "in_progress";
  const standupSpeakerCard =
    standupMeeting?.cards.find(
      (card) => card.agentId === standupMeeting.currentSpeakerAgentId,
    ) ?? null;
  const activeMonitorComputer = useMemo(() => {
    if (!monitorAgentId) return null;
    const deskIdx = assignedDeskIndexByAgentId[monitorAgentId];
    if (typeof deskIdx !== "number") return null;
    const computerItems = furniture.filter((item) => item.type === "computer");
    return (
      computerItems.find(
        (item) => resolveDeskIndexForItem(item, deskLocations) === deskIdx,
      ) ?? null
    );
  }, [assignedDeskIndexByAgentId, deskLocations, furniture, monitorAgentId]);
  const agentRosterVisible = agentRosterOpen && !immersiveOverlayActive;
  const selectedItem = useMemo(
    () => furniture.find((item) => item._uid === selectedUid) ?? null,
    [furniture, selectedUid],
  );
  const selectedDeskAssignmentAgentId =
    selectedItem?.type === "desk_cubicle"
      ? (deskAssignmentByDeskUid[selectedItem._uid] ?? "")
      : "";
  const selectedDeskActionItem = useMemo(
    () =>
      deskActionUid
        ? (furniture.find(
            (item) => item._uid === deskActionUid && item.type === "desk_cubicle",
          ) ?? null)
        : null,
    [deskActionUid, furniture],
  );
  const selectedDeskActionAssignedAgentId =
    selectedDeskActionItem ? (deskAssignmentByDeskUid[selectedDeskActionItem._uid] ?? "") : "";
  const selectedDeskActionAssignedAgent = useMemo(
    () =>
      selectedDeskActionAssignedAgentId
        ? (agents.find((agent) => agent.id === selectedDeskActionAssignedAgentId) ?? null)
        : null,
    [agents, selectedDeskActionAssignedAgentId],
  );

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      saveFurniture(furniture, storageNamespace);
    }, 300);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [furniture, storageNamespace]);

  useEffect(() => {
    if (readOnly || storageNamespace !== "default") return;
    const gatewayUrl = atmAnalytics?.gatewayUrl?.trim() ?? "";
    if (!gatewayUrl) return;
    const timeoutId = window.setTimeout(() => {
      void fetch("/api/office/layout", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          snapshot: {
            gatewayUrl,
            timestamp: new Date().toISOString(),
            width: LOCAL_OFFICE_CANVAS_WIDTH,
            height: LOCAL_OFFICE_CANVAS_HEIGHT,
            furniture,
          },
        }),
      }).catch((error) => {
        console.error("Failed to sync office layout snapshot.", error);
      });
    }, 500);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [atmAnalytics?.gatewayUrl, furniture, readOnly, storageNamespace]);

  useEffect(() => {
    if (followAgentId && monitorAgentId) {
      const timer = window.setTimeout(() => {
        setFollowAgentId(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [followAgentId, monitorAgentId]);

  useEffect(() => {
    if (followAgentId && activeAtmUid) {
      const timer = window.setTimeout(() => {
        setFollowAgentId(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeAtmUid, followAgentId]);

  useEffect(() => {
    if (followAgentId && phoneBoothAgentId) {
      const timer = window.setTimeout(() => {
        setFollowAgentId(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [followAgentId, phoneBoothAgentId]);

  useEffect(() => {
    effectivePhoneBoothAgentIdRef.current = effectivePhoneBoothAgentId;
    effectivePhoneCallScenarioRef.current = effectivePhoneCallScenario;
    phoneBoothAgentIdRef.current = phoneBoothAgentId;
    onPhoneCallSpeakRef.current = onPhoneCallSpeak;
    onPhoneCallCompleteRef.current = onPhoneCallComplete;
    onStandupArrivalsChangeRef.current = onStandupArrivalsChange;
  }, [
    effectivePhoneBoothAgentId,
    effectivePhoneCallScenario,
    onPhoneCallComplete,
    onPhoneCallSpeak,
    onStandupArrivalsChange,
    phoneBoothAgentId,
  ]);


  const getBoothAudioContext = useCallback(async () => {
    if (typeof window === "undefined") return null;
    const AudioContextCtor =
      window.AudioContext ||
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((window as any).webkitAudioContext as typeof AudioContext | undefined);
    if (!AudioContextCtor) return null;
    if (!boothAudioCtxRef.current) {
      boothAudioCtxRef.current = new AudioContextCtor();
    }
    if (boothAudioCtxRef.current.state === "suspended") {
      await boothAudioCtxRef.current.resume();
    }
    return boothAudioCtxRef.current;
  }, []);

  const playPhoneKeyTone = useCallback(async () => {
    const audioContext = await getBoothAudioContext();
    if (!audioContext) return;
    const now = audioContext.currentTime;
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();
    oscillator.type = "square";
    oscillator.frequency.setValueAtTime(1320, now);
    gainNode.gain.setValueAtTime(0.0001, now);
    gainNode.gain.exponentialRampToValueAtTime(0.028, now + 0.006);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.09);
  }, [getBoothAudioContext]);


  const playPhoneRingTone = useCallback(async () => {
    const audioContext = await getBoothAudioContext();
    if (!audioContext) return 1400;
    const now = audioContext.currentTime;
    const gainNode = audioContext.createGain();
    gainNode.gain.setValueAtTime(0.0001, now);
    gainNode.connect(audioContext.destination);

    const oscillatorA = audioContext.createOscillator();
    oscillatorA.type = "sine";
    oscillatorA.frequency.setValueAtTime(440, now);
    oscillatorA.connect(gainNode);

    const oscillatorB = audioContext.createOscillator();
    oscillatorB.type = "sine";
    oscillatorB.frequency.setValueAtTime(480, now);
    oscillatorB.connect(gainNode);

    gainNode.gain.exponentialRampToValueAtTime(0.05, now + 0.04);
    gainNode.gain.exponentialRampToValueAtTime(0.05, now + 0.44);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, now + 0.64);
    gainNode.gain.setValueAtTime(0.0001, now + 0.86);
    gainNode.gain.exponentialRampToValueAtTime(0.05, now + 0.9);
    gainNode.gain.exponentialRampToValueAtTime(0.05, now + 1.24);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, now + 1.36);

    oscillatorA.start(now);
    oscillatorB.start(now);
    oscillatorA.stop(now + 1.38);
    oscillatorB.stop(now + 1.38);
    return 1400;
  }, [getBoothAudioContext]);

  const playBoothVoice = useCallback(
    async (text: string): Promise<void> => {
      try {
        const response = await fetch("/api/office/voice/reply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            voiceId: voiceRepliesVoiceId ?? undefined,
            speed: voiceRepliesSpeed ?? 1,
          }),
        });
        if (!response.ok) return;
        const blob = await response.blob();
        const audioContext = await getBoothAudioContext();
        if (!audioContext) return;
        if (audioContext.state === "suspended") {
          await audioContext.resume();
        }
        const arrayBuffer = await blob.arrayBuffer();
        const decoded = await audioContext.decodeAudioData(
          arrayBuffer.slice(0),
        );
        const source = audioContext.createBufferSource();
        source.buffer = decoded;
        source.connect(audioContext.destination);
        source.start();
      } catch (error) {
        console.warn("Booth voice playback failed.", error);
      }
    },
    [getBoothAudioContext, voiceRepliesSpeed, voiceRepliesVoiceId],
  );

  useEffect(() => {
    if (followAgentId && (activeGithubTerminalUid || githubReviewAgentId)) {
      const timer = window.setTimeout(() => {
        setFollowAgentId(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeGithubTerminalUid, followAgentId, githubReviewAgentId]);

  useEffect(() => {
    if (followAgentId && (activeQaTerminalUid || qaTestingAgentId)) {
      const timer = window.setTimeout(() => {
        setFollowAgentId(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeQaTerminalUid, followAgentId, qaTestingAgentId]);

  useEffect(() => {
    if (monitorAgentId && activeAtmUid) {
      const timer = window.setTimeout(() => {
        setActiveAtmUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeAtmUid, monitorAgentId, setActiveAtmUid]);

  useEffect(() => {
    if (monitorAgentId && activeGithubTerminalUid) {
      const timer = window.setTimeout(() => {
        setActiveGithubTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeGithubTerminalUid, monitorAgentId]);

  useEffect(() => {
    if (monitorAgentId && activeQaTerminalUid) {
      const timer = window.setTimeout(() => {
        setActiveQaTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeQaTerminalUid, monitorAgentId]);

  useEffect(() => {
    if (activeAtmUid && activeGithubTerminalUid) {
      const timer = window.setTimeout(() => {
        setActiveGithubTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeAtmUid, activeGithubTerminalUid]);

  useEffect(() => {
    if (activeAtmUid && activeQaTerminalUid) {
      const timer = window.setTimeout(() => {
        setActiveQaTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeAtmUid, activeQaTerminalUid]);

  useEffect(() => {
    if (!phoneBoothAgentId) return;
    const timer = window.setTimeout(() => {
      if (activeAtmUid) {
        setActiveAtmUid(null);
      }
      if (activeGithubTerminalUid) {
        setActiveGithubTerminalUid(null);
      }
      if (activeQaTerminalUid) {
        setActiveQaTerminalUid(null);
      }
      if (monitorAgentId) {
        onMonitorSelect?.(null);
      }
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeAtmUid,
    activeGithubTerminalUid,
    activeQaTerminalUid,
    monitorAgentId,
    onMonitorSelect,
    phoneBoothAgentId,
    setActiveAtmUid,
  ]);

  useEffect(() => {
    if (activeGithubTerminalUid && activeQaTerminalUid) {
      const timer = window.setTimeout(() => {
        setActiveQaTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeGithubTerminalUid, activeQaTerminalUid]);

  useEffect(() => {
    const syncArrivalState = () => {
      const agentLookup = renderAgentLookupRef.current;

      if (!githubReviewAgentId) {
        setGithubCommandArrived(false);
      } else {
        const agent = agentLookup.get(githubReviewAgentId);
        const arrived = Boolean(
          agent &&
          Math.hypot(
            agent.x - SERVER_ROOM_TARGET.x,
            agent.y - SERVER_ROOM_TARGET.y,
          ) < 16,
        );
        setGithubCommandArrived((current) =>
          current === arrived ? current : arrived,
        );
      }

      if (!qaTestingAgentId) {
        setQaCommandArrived(false);
      } else {
        const agent = agentLookup.get(qaTestingAgentId);
        const arrived = Boolean(
          agent &&
          agent.interactionTarget === "qa_lab" &&
          agent.qaLabStage === "station" &&
          Math.hypot(agent.x - agent.targetX, agent.y - agent.targetY) < 16,
        );
        setQaCommandArrived((current) =>
          current === arrived ? current : arrived,
        );
      }

      if (!phoneBoothAgentId) {
        setPhoneBoothCommandArrived(false);
        setPhoneBoothDoorOpen(false);
      } else {
        const agent = agentLookup.get(phoneBoothAgentId);
        const arrived = Boolean(
          agent &&
          agent.interactionTarget === "phone_booth" &&
          agent.phoneBoothStage === "receiver" &&
          Math.hypot(agent.x - agent.targetX, agent.y - agent.targetY) < 16,
        );
        const doorOpen = Boolean(
          agent &&
          agent.interactionTarget === "phone_booth" &&
          agent.phoneBoothStage !== undefined &&
          agent.phoneBoothStage !== "door_outer",
        );
        setPhoneBoothCommandArrived((current) =>
          current === arrived ? current : arrived,
        );
        setPhoneBoothDoorOpen((current) =>
          current === doorOpen ? current : doorOpen,
        );
      }

      if (!standupActive || !standupMeeting) {
        const nextArrivalsKey = "";
        if (lastStandupArrivalKeyRef.current === nextArrivalsKey) return;
        lastStandupArrivalKeyRef.current = nextArrivalsKey;
        onStandupArrivalsChangeRef.current?.([]);
        return;
      }

      const arrivedParticipants = standupMeeting.participantOrder.filter(
        (agentId) => {
          const agent = agentLookup.get(agentId);
          if (!agent || agent.interactionTarget !== "meeting_room")
            return false;
          return (
            Math.hypot(agent.x - agent.targetX, agent.y - agent.targetY) < 18
          );
        },
      );
      const nextArrivalsKey = arrivedParticipants.join("|");
      if (lastStandupArrivalKeyRef.current === nextArrivalsKey) return;
      lastStandupArrivalKeyRef.current = nextArrivalsKey;
      onStandupArrivalsChangeRef.current?.(arrivedParticipants);
    };

    syncArrivalState();
    const intervalId = window.setInterval(syncArrivalState, 150);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    githubReviewAgentId,
    phoneBoothAgentId,
    qaTestingAgentId,
    renderAgentLookupRef,
    standupActive,
    standupMeeting,
  ]);

  useEffect(() => {
    const resetTimer = window.setTimeout(() => {
      setPhoneBoothImmersiveReady(false);
    }, 0);
    if (!phoneBoothViewActive || !effectivePhoneCallScenario) {
      return () => {
        window.clearTimeout(resetTimer);
      };
    }
    const timer = window.setTimeout(() => {
      setPhoneBoothImmersiveReady(true);
    }, 900);
    return () => {
      window.clearTimeout(resetTimer);
      window.clearTimeout(timer);
    };
  }, [effectivePhoneCallScenario, phoneBoothViewActive]);

  useEffect(() => {
    if (!phoneBoothImmersive || !activePhoneCallFlowKey) {
      activePhoneCallFlowKeyRef.current = null;
      const timer = window.setTimeout(() => {
        setPhoneCallStep("dialing");
        setDialedDigits("");
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
    if (activePhoneCallFlowKeyRef.current === activePhoneCallFlowKey) {
      return;
    }
    activePhoneCallFlowKeyRef.current = activePhoneCallFlowKey;
    const scenario = effectivePhoneCallScenarioRef.current;
    const boothAgentId = effectivePhoneBoothAgentIdRef.current;
    if (!scenario || !boothAgentId) {
      return;
    }
    const digits = scenario.dialNumber.replace(/\s+/g, "");
    const initTimer = window.setTimeout(() => {
      setPhoneCallStep("dialing");
      setDialedDigits("");
    }, 0);
    let digitIndex = 0;
    let digitTimer: number | null = null;
    let stageTimer: number | null = null;
    let cancelled = false;

    const advanceDigits = () => {
      digitTimer = window.setInterval(() => {
        digitIndex += 1;
        const nextChunk = digits.slice(0, digitIndex);
        const nextCharacter = digits[digitIndex - 1] ?? "";
        setDialedDigits(nextChunk);
        if (/\d/.test(nextCharacter)) {
          void playPhoneKeyTone();
        }
        if (digitIndex >= digits.length && digitTimer !== null) {
          window.clearInterval(digitTimer);
          digitTimer = null;
          setPhoneCallStep("ringing");
          void playPhoneRingTone().then((ringDurationMs) => {
            if (cancelled) return;
            stageTimer = window.setTimeout(() => {
              if (cancelled) return;
              setPhoneCallStep("speaking");
              if (scenario.spokenText?.trim()) {
                void playBoothVoice(scenario.spokenText);
              }
              onPhoneCallSpeakRef.current?.({
                agentId: boothAgentId,
                requestKey: `${boothAgentId}:${scenario.dialNumber}:${scenario.spokenText ?? ""}`,
                scenario,
              });
              const speechDurationMs =
                estimatePhoneSpeechDurationMs(scenario.spokenText) + 2_500;
              stageTimer = window.setTimeout(() => {
                setPhoneCallStep("reply");
                stageTimer = window.setTimeout(() => {
                  setPhoneCallStep("complete");
                  stageTimer = window.setTimeout(() => {
                    if (phoneBoothAgentIdRef.current) {
                      onPhoneCallCompleteRef.current?.(
                        phoneBoothAgentIdRef.current,
                      );
                    }
                  }, 2000);
                }, 1600);
              }, speechDurationMs);
            }, ringDurationMs);
          });
        }
      }, 170);
    };

    advanceDigits();
    return () => {
      window.clearTimeout(initTimer);
      cancelled = true;
      if (digitTimer !== null) {
        window.clearInterval(digitTimer);
      }
      if (stageTimer !== null) {
        window.clearTimeout(stageTimer);
      }
    };
  }, [
    activePhoneCallFlowKey,
    phoneBoothImmersive,
    playBoothVoice,
    playPhoneKeyTone,
    playPhoneRingTone,
  ]);

  useEffect(() => {
    const activeViewKey =
      phoneBoothAgentId && phoneBoothCommandArrived
        ? `agent:${phoneBoothAgentId}`
        : null;
    if (!activeViewKey && prevPhoneBoothViewRef.current) {
      cameraPresetRef.current = overviewPreset;
    }
    if (!activeViewKey || !activePhoneBooth) {
      prevPhoneBoothViewRef.current = activeViewKey;
      return;
    }
    const { width, height } = getItemBaseSize(activePhoneBooth);
    const [wx, , wz] = toWorld(
      activePhoneBooth.x + width / 2,
      activePhoneBooth.y + height / 2,
    );
    cameraPresetRef.current = {
      pos: [wx + 0.1, 1.18, wz + 0.86],
      target: [wx, 1.08, wz - 0.04],
      zoom: 210,
    };
    prevPhoneBoothViewRef.current = activeViewKey;
  }, [
    activePhoneBooth,
    overviewPreset,
    phoneBoothAgentId,
    phoneBoothCommandArrived,
  ]);

  // The monitor and ATM camera-settle timers live in the parent screen
  // (OfficeScreen) with their overlays; the ready flags arrive as props.

  useEffect(() => {
    const resetTimer = window.setTimeout(() => {
      setGithubImmersiveReady(false);
    }, 0);
    const githubViewActive =
      Boolean(activeGithubTerminalUid) ||
      Boolean(githubReviewAgentId && githubCommandArrived);
    if (!githubViewActive) {
      return () => {
        window.clearTimeout(resetTimer);
      };
    }
    const timer = window.setTimeout(() => {
      setGithubImmersiveReady(true);
    }, 900);
    return () => {
      window.clearTimeout(resetTimer);
      window.clearTimeout(timer);
    };
  }, [activeGithubTerminalUid, githubCommandArrived, githubReviewAgentId]);

  useEffect(() => {
    const resetTimer = window.setTimeout(() => {
      setQaImmersiveReady(false);
    }, 0);
    const qaViewActive =
      Boolean(activeQaTerminalUid) ||
      Boolean(qaTestingAgentId && qaCommandArrived);
    if (!qaViewActive) {
      return () => {
        window.clearTimeout(resetTimer);
      };
    }
    const timer = window.setTimeout(() => {
      setQaImmersiveReady(true);
    }, 900);
    return () => {
      window.clearTimeout(resetTimer);
      window.clearTimeout(timer);
    };
  }, [activeQaTerminalUid, qaCommandArrived, qaTestingAgentId]);

  useEffect(() => {
    if (!standupMeeting) {
      const timer = window.setTimeout(() => {
        setStandupBoardOpen(false);
      }, 0);
      autoOpenedStandupIdRef.current = null;
      return () => {
        window.clearTimeout(timer);
      };
    }
    const everyoneArrived =
      standupMeeting.participantOrder.length > 0 &&
      standupMeeting.participantOrder.every((agentId) =>
        standupMeeting.arrivedAgentIds.includes(agentId),
      );
    if (
      !standupAutoOpenBoard ||
      standupMeeting.phase !== "in_progress" ||
      !everyoneArrived ||
      autoOpenedStandupIdRef.current === standupMeeting.id
    ) {
      return;
    }
    autoOpenedStandupIdRef.current = standupMeeting.id;
    if (meetingTable) {
      const radius = meetingTable.r ?? 60;
      const centerX = meetingTable.x + radius;
      const centerY = meetingTable.y + radius;
      const [wx, , wz] = toWorld(centerX, centerY);
      cameraPresetRef.current = {
        pos: [wx + 1.8, 1.35, wz + 1.55],
        target: [wx, 0.62, wz],
        zoom: 180,
      };
    }
    const timer = window.setTimeout(() => {
      setStandupBoardOpen(true);
    }, 900);
    return () => {
      window.clearTimeout(timer);
    };
  }, [meetingTable, setStandupBoardOpen, standupAutoOpenBoard, standupMeeting]);

  useEffect(() => {
    if (!monitorAgentId && prevMonitorAgentIdRef.current) {
      cameraPresetRef.current = overviewPreset;
    }
    if (!monitorAgentId || !activeMonitorComputer) {
      prevMonitorAgentIdRef.current = monitorAgentId;
      return;
    }
    const [wx, , wz] = toWorld(
      activeMonitorComputer.x,
      activeMonitorComputer.y,
    );
    cameraPresetRef.current = {
      pos: [wx + 0.004, 0.835, wz + 0.135],
      target: [wx + 0.002, 0.81, wz - 0.055],
      zoom: 330,
    };
    prevMonitorAgentIdRef.current = monitorAgentId;
  }, [activeMonitorComputer, monitorAgentId, overviewPreset]);

  useEffect(() => {
    if (activeAtmUid && !activeAtm) {
      const timer = window.setTimeout(() => {
        setActiveAtmUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeAtm, activeAtmUid, overviewPreset, setActiveAtmUid]);

  useEffect(() => {
    if (activeKanbanUid && !activeKanbanBoard) {
      const timer = window.setTimeout(() => {
        setActiveKanbanUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeKanbanBoard, activeKanbanUid, setActiveKanbanUid]);

  useEffect(() => {
    if (activeGithubTerminalUid && !activeGithubTerminal) {
      const timer = window.setTimeout(() => {
        setActiveGithubTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeGithubTerminal, activeGithubTerminalUid]);

  useEffect(() => {
    if (activeQaTerminalUid && !activeQaTerminal) {
      const timer = window.setTimeout(() => {
        setActiveQaTerminalUid(null);
      }, 0);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [activeQaTerminal, activeQaTerminalUid]);

  useEffect(() => {
    if (!activeAtmUid && prevAtmUidRef.current) {
      cameraPresetRef.current = overviewPreset;
    }
    if (!activeAtmUid || !activeAtm) {
      prevAtmUidRef.current = activeAtmUid;
      return;
    }
    const { width, height } = getItemBaseSize(activeAtm);
    const [wx, , wz] = toWorld(
      activeAtm.x + width / 2,
      activeAtm.y + height / 2,
    );
    const frontVector = new THREE.Vector3(0, 0, 1).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      getItemRotationRadians(activeAtm),
    );
    cameraPresetRef.current = {
      pos: [wx + frontVector.x * 0.72, 0.86, wz + frontVector.z * 0.72],
      target: [wx + frontVector.x * 0.02, 0.72, wz + frontVector.z * 0.02],
      zoom: 250,
    };
    prevAtmUidRef.current = activeAtmUid;
  }, [activeAtm, activeAtmUid, overviewPreset]);

  useEffect(() => {
    prevKanbanUidRef.current = activeKanbanUid;
  }, [activeKanbanUid]);

  useEffect(() => {
    const activeViewKey = activeGithubTerminalUid
      ? `manual:${activeGithubTerminalUid}`
      : githubReviewAgentId && githubCommandArrived
        ? `agent:${githubReviewAgentId}`
        : null;
    if (!activeViewKey && prevGithubViewRef.current) {
      cameraPresetRef.current = overviewPreset;
    }
    if (!activeViewKey || !activeGithubTerminal) {
      prevGithubViewRef.current = activeViewKey;
      return;
    }
    const { width, height } = getItemBaseSize(activeGithubTerminal);
    const [wx, , wz] = toWorld(
      activeGithubTerminal.x + width / 2,
      activeGithubTerminal.y + height / 2,
    );
    const frontVector = new THREE.Vector3(0, 0, 1).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      getItemRotationRadians(activeGithubTerminal),
    );
    cameraPresetRef.current = {
      pos: [wx + frontVector.x * 0.74, 0.9, wz + frontVector.z * 0.74],
      target: [wx + frontVector.x * 0.04, 0.74, wz + frontVector.z * 0.04],
      zoom: 260,
    };
    prevGithubViewRef.current = activeViewKey;
  }, [
    activeGithubTerminal,
    activeGithubTerminalUid,
    githubCommandArrived,
    githubReviewAgentId,
    overviewPreset,
  ]);

  useEffect(() => {
    const activeViewKey = activeQaTerminalUid
      ? `manual:${activeQaTerminalUid}`
      : qaTestingAgentId && qaCommandArrived
        ? `agent:${qaTestingAgentId}`
        : null;
    if (!activeViewKey && prevQaViewRef.current) {
      cameraPresetRef.current = overviewPreset;
    }
    if (!activeViewKey || !activeQaTerminal) {
      prevQaViewRef.current = activeViewKey;
      return;
    }
    const { width, height } = getItemBaseSize(activeQaTerminal);
    const [wx, , wz] = toWorld(
      activeQaTerminal.x + width / 2,
      activeQaTerminal.y + height / 2,
    );
    const frontVector = new THREE.Vector3(0, 0, 1).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      getItemRotationRadians(activeQaTerminal),
    );
    cameraPresetRef.current = {
      pos: [wx + frontVector.x * 0.8, 0.92, wz + frontVector.z * 0.8],
      target: [wx + frontVector.x * 0.04, 0.74, wz + frontVector.z * 0.04],
      zoom: 245,
    };
    prevQaViewRef.current = activeViewKey;
  }, [
    activeQaTerminal,
    activeQaTerminalUid,
    overviewPreset,
    qaCommandArrived,
    qaTestingAgentId,
  ]);

  // --- Interaction ---
  const handleFurniturePointerDown = useCallback(
    (uid: string) => {
      if (!editMode) return;
      if (drag.kind === "placing") return;
      setSelectedUid(uid);
      setDrawerOpen(false);
      setDrag({ kind: "moving", uid });
    },
    [drag.kind, editMode],
  );

  const resolveAgentIdForDeskItem = useCallback(
    (uid: string) => {
      const item = furniture.find((entry) => entry._uid === uid);
      if (!item) return null;
      const deskIdx = resolveDeskIndexForItem(
        item,
        getDeskLocations(furniture),
      );
      if (deskIdx < 0) return null;
      for (const [id, index] of deskByAgentRef.current) {
        if (index === deskIdx) return id;
      }
      return null;
    },
    [deskByAgentRef, furniture],
  );

  const openKanbanBoard = useCallback(
    (item: FurnitureItem | null) => {
      if (!item || item.type !== "kanban_board") return;
      if (!taskManagerEnabled) {
        setActiveKanbanUid(null);
        onKanbanInteract?.();
        return;
      }
      setFollowAgentId(null);
      setActiveAtmUid(null);
      setActiveGithubTerminalUid(null);
      setActiveQaTerminalUid(null);
      onMonitorSelect?.(null);
      setActiveKanbanUid(item._uid);
    },
    [
      onMonitorSelect,
      onKanbanInteract,
      setActiveAtmUid,
      setActiveKanbanUid,
      taskManagerEnabled,
    ],
  );

  // E3 Idea 2: click a desk to send its assigned agent to walk and sit there.
  const handleDeskClick = useCallback(
    (uid: string) => {
      if (editMode) return;
      const item = furniture.find((f) => f._uid === uid);
      if (!item) return;
      if (item.type !== "desk_cubicle") {
        setDeskActionUid(null);
        setDeskAssignPickerOpen(false);
      }
      if (item.type !== "kanban_board" && activeKanbanUid) {
        setActiveKanbanUid(null);
      }
      if (item.type === "pingpong") {
        const now = Date.now();
        const [tableWx, , tableWz] = toWorld(
          item.x + (item.w ?? 100) / 2,
          item.y + (item.h ?? 60) / 2,
        );
        setFollowAgentId(null);
        setActiveAtmUid(null);
        onMonitorSelect?.(null);
        cameraPresetRef.current = {
          pos: [tableWx + 2.4, 2.8, tableWz + 2.1],
          target: [tableWx, 0.45, tableWz],
          zoom: 105,
        };
        const targets = resolvePingPongTargets(item);
        const activePlayers = [...renderAgentsRef.current]
          .filter((agent) => agent.pingPongTableUid === item._uid)
          .sort(
            (left, right) =>
              (left.pingPongSide ?? 0) - (right.pingPongSide ?? 0),
          );
        const availableAgents =
          activePlayers.length === 2
            ? activePlayers
            : [...renderAgentsRef.current]
                .filter(
                  (agent) =>
                    agent.status === "idle" &&
                    agent.state !== "walking" &&
                    agent.pingPongUntil === undefined,
                )
                .sort((left, right) => {
                  const leftDistance = Math.hypot(
                    left.x - (item.x + (item.w ?? 100) / 2),
                    left.y - (item.y + (item.h ?? 60) / 2),
                  );
                  const rightDistance = Math.hypot(
                    right.x - (item.x + (item.w ?? 100) / 2),
                    right.y - (item.y + (item.h ?? 60) / 2),
                  );
                  return leftDistance - rightDistance;
                })
                .slice(0, 2);
        if (availableAgents.length < 2) return;
        availableAgents.forEach((agent, index) => {
          const target = targets[index];
          if (!target) return;
          Object.assign(agent, {
            targetX: target.x,
            targetY: target.y,
            path: planPath(agent.x, agent.y, target.x, target.y),
            facing: target.facing,
            state: "walking",
            walkSpeed: Math.max(agent.walkSpeed, PING_PONG_APPROACH_SPEED),
            pingPongUntil: now + PING_PONG_SESSION_MS,
            pingPongTargetX: target.x,
            pingPongTargetY: target.y,
            pingPongFacing: target.facing,
            pingPongPartnerId: availableAgents[1 - index]?.id,
            pingPongTableUid: item._uid,
            pingPongSide: index as 0 | 1,
            pingPongPreviousWalkSpeed:
              agent.pingPongPreviousWalkSpeed ?? agent.walkSpeed,
          } satisfies Partial<RenderAgent>);
        });
        setMoodByAgentId((prev) => {
          const next = { ...prev };
          for (const agent of availableAgents) {
            next[agent.id] = { emoji: "🏓", ts: now };
          }
          return next;
        });
        window.setTimeout(() => {
          setMoodByAgentId((prev) => {
            const next = { ...prev };
            for (const agent of availableAgents) {
              if (next[agent.id]?.emoji === "🏓") delete next[agent.id];
            }
            return next;
          });
        }, 3_500);
        return;
      }
      if (item.type === "atm") {
        setFollowAgentId(null);
        setActiveKanbanUid(null);
        setActiveGithubTerminalUid(null);
        setActiveQaTerminalUid(null);
        onMonitorSelect?.(null);
        setActiveAtmUid(uid);
        return;
      }
      if (item.type === "phone_booth") {
        // User-initiated booth calls open the parent's voice-call room; the
        // in-canvas booth takeover stays reserved for agent-directive calls.
        setFollowAgentId(null);
        setActiveKanbanUid(null);
        setActiveAtmUid(null);
        setActiveGithubTerminalUid(null);
        setActiveQaTerminalUid(null);
        onMonitorSelect?.(null);
        onPhoneBoothUserCall?.();
        return;
      }
      if (item.type === "server_terminal") {
        setFollowAgentId(null);
        setActiveKanbanUid(null);
        setActiveAtmUid(null);
        setActiveQaTerminalUid(null);
        onMonitorSelect?.(null);
        setActiveGithubTerminalUid(uid);
        return;
      }
      if (item.type === "server_rack") {
        setFollowAgentId(null);
        setActiveKanbanUid(null);
        setActiveAtmUid(null);
        setActiveQaTerminalUid(null);
        onMonitorSelect?.(null);
        setActiveGithubTerminalUid(serverTerminal?._uid ?? uid);
        return;
      }
      if (
        item.type === "qa_terminal" ||
        item.type === "device_rack" ||
        item.type === "test_bench"
      ) {
        setFollowAgentId(null);
        setActiveKanbanUid(null);
        setActiveAtmUid(null);
        setActiveGithubTerminalUid(null);
        onMonitorSelect?.(null);
        setActiveQaTerminalUid(
          item.type === "qa_terminal" ? uid : (qaTerminal?._uid ?? uid),
        );
        return;
      }
      if (item.type === "kanban_board") {
        openKanbanBoard(item);
        return;
      }
      if (
        item.type === "round_table" &&
        item.x >= 0 &&
        item.x <= 290 &&
        item.y >= 0 &&
        item.y <= 235
      ) {
        onStandupStartRequested?.();
        return;
      }
      if (item.type === "computer") {
        const agentId = resolveAgentIdForDeskItem(uid);
        if (!agentId) return;
        setActiveGithubTerminalUid(null);
        setActiveQaTerminalUid(null);
        setActiveAtmUid(null);
        onMonitorSelect?.(agentId);
        return;
      }
      if (item.type !== "desk_cubicle") return;
      setDeskActionUid(item._uid);
      setDeskAssignPickerOpen(false);
    },
    [
      editMode,
      furniture,
      activeKanbanUid,
      openKanbanBoard,
      onMonitorSelect,
      onPhoneBoothUserCall,
      onStandupStartRequested,
      qaTerminal,
      resolveAgentIdForDeskItem,
      planPath,
      renderAgentsRef,
      serverTerminal,
      setActiveAtmUid,
      setActiveKanbanUid,
    ],
  );

  const sendAssignedAgentToDesk = useCallback(
    (deskItem: FurnitureItem) => {
      const agentId = deskAssignmentByDeskUid[deskItem._uid];
      if (!agentId) return;
      const agent = renderAgentLookupRef.current.get(agentId);
      if (!agent) return;
      const tx = deskItem.x + 40;
      const ty = deskItem.y - 5;
      const path = planPath(agent.x, agent.y, tx, ty);
      Object.assign(agent, {
        targetX: tx,
        targetY: ty,
        path,
        state: "walking",
      });
    },
    [deskAssignmentByDeskUid, planPath, renderAgentLookupRef],
  );

  const handleGoToDesk = useCallback(() => {
    if (!selectedDeskActionItem) return;
    setActiveKanbanUid(null);
    setActiveGithubTerminalUid(null);
    setActiveQaTerminalUid(null);
    setActiveAtmUid(null);
    sendAssignedAgentToDesk(selectedDeskActionItem);
    setDeskActionUid(null);
    setDeskAssignPickerOpen(false);
  }, [
    selectedDeskActionItem,
    sendAssignedAgentToDesk,
    setActiveAtmUid,
    setActiveKanbanUid,
  ]);

  const handleFurniturePointerOver = useCallback(
    (uid: string) => setHoverUid(uid),
    [],
  );
  const handleFurniturePointerOut = useCallback(() => setHoverUid(null), []);
  // The standup board overlay renders in the parent screen; when it closes
  // while the meeting is still live (the user dismissed it, as opposed to
  // the meeting ending and auto-closing it), return the camera to the
  // overview unless another focus view owns it.
  const prevStandupBoardOpenRef = useRef(standupBoardOpen);
  useEffect(() => {
    const wasOpen = prevStandupBoardOpenRef.current;
    prevStandupBoardOpenRef.current = standupBoardOpen;
    if (!wasOpen || standupBoardOpen || !standupMeeting) return;
    if (
      !followAgentId &&
      !monitorAgentId &&
      !activeAtmUid &&
      !activeGithubTerminalUid &&
      !activeQaTerminalUid
    ) {
      cameraPresetRef.current = overviewPreset;
    }
  }, [
    activeAtmUid,
    activeGithubTerminalUid,
    activeQaTerminalUid,
    followAgentId,
    monitorAgentId,
    overviewPreset,
    standupBoardOpen,
    standupMeeting,
  ]);

  useEffect(() => {
    const hoveredItem = hoverUid
      ? (furniture.find((item) => item._uid === hoverUid) ?? null)
      : null;
    const hoveredMeetingTable =
      hoveredItem?.type === "round_table" &&
      hoveredItem.x >= 0 &&
      hoveredItem.x <= 290 &&
      hoveredItem.y >= 0 &&
      hoveredItem.y <= 235;
    document.body.style.cursor =
      hoveredItem?.type === "pingpong" ||
      hoveredItem?.type === "atm" ||
      hoveredItem?.type === "phone_booth" ||
      hoveredItem?.type === "server_rack" ||
      hoveredItem?.type === "qa_terminal" ||
      hoveredItem?.type === "device_rack" ||
      hoveredItem?.type === "test_bench" ||
      hoveredItem?.type === "server_terminal" ||
      hoveredItem?.type === "kanban_board" ||
      hoveredMeetingTable
        ? "pointer"
        : "";
    return () => {
      document.body.style.cursor = "";
    };
  }, [furniture, hoverUid]);

  const worldToCanvas = useCallback(
    (wx: number, wz: number) => ({
      cx: snap(Math.round((wx + CANVAS_W * SCALE * 0.5) / SCALE)),
      cy: snap(Math.round((wz + CANVAS_H * SCALE * 0.5) / SCALE)),
    }),
    [],
  );

  const wallGhostItem = useMemo(() => {
    if (drag.kind !== "placing" || drag.itemType !== "wall" || !ghostPos) {
      return null;
    }
    const { cx, cy } = worldToCanvas(ghostPos[0], ghostPos[2]);
    const start = wallDrawStart ?? { x: cx, y: cy };
    return createWallItem(start, { x: cx, y: cy }, "__wall_ghost__");
  }, [drag, ghostPos, wallDrawStart, worldToCanvas]);

  const handleFloorMove = useCallback(
    (wx: number, wz: number) => {
      if (drag.kind === "placing") setGhostPos([wx, 0, wz]);
      if (drag.kind === "moving") {
        const { cx, cy } = worldToCanvas(wx, wz);
        setFurniture((prev) =>
          prev.map((item) =>
            item._uid === drag.uid ? { ...item, x: cx, y: cy } : item,
          ),
        );
      }
    },
    [drag, worldToCanvas],
  );

  const handleFloorClick = useCallback(
    (wx: number, wz: number) => {
      if (drag.kind === "placing") {
        const { cx, cy } = worldToCanvas(wx, wz);
        if (drag.itemType === "wall") {
          if (!wallDrawStart) {
            setWallDrawStart({ x: cx, y: cy });
            setGhostPos([wx, 0, wz]);
            return;
          }
          const newWall = createWallItem(
            wallDrawStart,
            { x: cx, y: cy },
            nextUid(),
          );
          setFurniture((prev) => [...prev, newWall]);
          setSelectedUid(newWall._uid);
          setDrawerOpen(false);
          setDrag({ kind: "idle" });
          setGhostPos(null);
          setWallDrawStart(null);
          return;
        }
        const palEntry = PALETTE.find((p) => p.type === drag.itemType);
        const isCouch = drag.itemType === "couch_v";
        const newItem: FurnitureItem = {
          _uid: nextUid(),
          type: isCouch ? "couch" : drag.itemType,
          x: cx,
          y: cy,
          ...palEntry?.defaults,
          ...(isCouch ? { vertical: true, w: 40, h: 80 } : {}),
        };
        if (drag.itemType === "desk_cubicle") {
          newItem.id = `desk_${furniture.filter((i) => i.type === "desk_cubicle").length}`;
        }
        setFurniture((prev) => [...prev, newItem]);
        setSelectedUid(newItem._uid);
        setDrawerOpen(false);
        setDrag({ kind: "idle" });
        setGhostPos(null);
        setWallDrawStart(null);
      }
      if (drag.kind === "moving") setDrag({ kind: "idle" });
    },
    [drag, furniture, wallDrawStart, worldToCanvas],
  );

  const startPlacing = useCallback((type: string) => {
    setDrag({ kind: "placing", itemType: type });
    setSelectedUid(null);
    setDrawerOpen(true);
    setWallDrawStart(null);
    setGhostPos(null);
  }, []);

  const closeSelectedEditor = useCallback(() => {
    setSelectedUid(null);
    setDrag({ kind: "idle" });
    setDrawerOpen(true);
  }, []);

  const updateSelectedItem = useCallback(
    (updater: (item: FurnitureItem) => FurnitureItem) => {
      if (!selectedUid) return;
      setFurniture((prev) =>
        prev.map((item) => (item._uid === selectedUid ? updater(item) : item)),
      );
    },
    [selectedUid],
  );

  const moveSelectedItem = useCallback(
    (deltaX: number, deltaY: number, deltaElevation = 0) => {
      updateSelectedItem((item) => ({
        ...item,
        x: snap(item.x + deltaX),
        y: snap(item.y + deltaY),
        elevation: Math.max(
          -0.4,
          Math.min(2.5, (item.elevation ?? 0) + deltaElevation),
        ),
      }));
    },
    [updateSelectedItem],
  );

  const rotateSelectedItem = useCallback(
    (deltaDegrees: number) => {
      updateSelectedItem((item) => ({
        ...item,
        facing: normalizeDegrees((item.facing ?? 0) + deltaDegrees),
      }));
    },
    [updateSelectedItem],
  );

  const handleDelete = useCallback(() => {
    if (!selectedUid) return;
    const selectedDeskUid =
      selectedItem?.type === "desk_cubicle" ? selectedItem._uid : null;
    if (selectedDeskUid) {
      onDeskAssignmentChange?.(selectedDeskUid, null);
    }
    setFurniture((prev) => prev.filter((i) => i._uid !== selectedUid));
    setSelectedUid(null);
    setDrawerOpen(true);
  }, [onDeskAssignmentChange, selectedItem, selectedUid]);

  const handleReset = () => {
    if (!window.confirm("Reset the office to the default layout?")) return;
    onDeskAssignmentsReset?.(
      furniture
        .filter((item) => item.type === "desk_cubicle")
        .map((item) => item._uid),
    );
    setFurniture(materializeDefaults(layoutPreset));
    setSelectedUid(null);
    setDrag({ kind: "idle" });
    setGhostPos(null);
    setWallDrawStart(null);
  };

  const toggleEdit = () => {
    setEditMode((prev) => {
      if (prev) {
        setSelectedUid(null);
        setDrag({ kind: "idle" });
        setDrawerOpen(false);
        setHoverUid(null);
        setGhostPos(null);
        setWallDrawStart(null);
      } else {
        setDrawerOpen(true);
        setDeskActionUid(null);
        setDeskAssignPickerOpen(false);
      }
      return !prev;
    });
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (githubImmersive) {
          e.preventDefault();
          if (activeGithubTerminalUid) {
            setActiveGithubTerminalUid(null);
          } else {
            onGithubReviewDismiss?.();
          }
          return;
        }
        if (qaImmersive) {
          e.preventDefault();
          if (activeQaTerminalUid) {
            setActiveQaTerminalUid(null);
          } else {
            onQaLabDismiss?.();
          }
          return;
        }
        if (monitorImmersive) {
          e.preventDefault();
          onMonitorSelect?.(null);
          return;
        }
        if (atmImmersive) {
          e.preventDefault();
          setActiveAtmUid(null);
          return;
        }
      }
      if (!editMode) return;
      if (e.key === "Escape") {
        if (drag.kind === "placing") {
          setDrag({ kind: "idle" });
          setGhostPos(null);
          setWallDrawStart(null);
          setDrawerOpen(true);
        } else {
          setSelectedUid(null);
          setDrawerOpen(true);
        }
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedUid) {
        if (document.activeElement?.tagName === "INPUT") return;
        e.preventDefault();
        handleDelete();
      }
      if (
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA"
      ) {
        return;
      }
      if (selectedUid) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          moveSelectedItem(-SNAP_GRID, 0);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          moveSelectedItem(SNAP_GRID, 0);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          moveSelectedItem(0, -SNAP_GRID);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          moveSelectedItem(0, SNAP_GRID);
        } else if (e.key === "PageUp") {
          e.preventDefault();
          moveSelectedItem(0, 0, ELEVATION_STEP);
        } else if (e.key === "PageDown") {
          e.preventDefault();
          moveSelectedItem(0, 0, -ELEVATION_STEP);
        } else if (e.key === "[") {
          e.preventDefault();
          rotateSelectedItem(-ROTATION_STEP_DEG);
        } else if (e.key === "]") {
          e.preventDefault();
          rotateSelectedItem(ROTATION_STEP_DEG);
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    activeQaTerminalUid,
    activeGithubTerminalUid,
    atmImmersive,
    editMode,
    drag,
    githubImmersive,
    handleDelete,
    monitorImmersive,
    moveSelectedItem,
    onGithubReviewDismiss,
    onMonitorSelect,
    onQaLabDismiss,
    qaImmersive,
    rotateSelectedItem,
    selectedUid,
    setActiveAtmUid,
  ]);

  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      if (
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA"
      )
        return;
      e.preventDefault();
      setSpaceDown(true);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      setSpaceDown(false);
      setSpaceDragging(false);
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, []);

  // New Idea 1: dismiss context menu on outside click.
  useEffect(() => {
    if (!contextMenu) return;
    const dismiss = () => setContextMenu(null);
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [contextMenu]);

  useEffect(() => {
    if (!deskActionUid) return;
    const dismiss = () => {
      setDeskActionUid(null);
      setDeskAssignPickerOpen(false);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [deskActionUid]);

  // New Idea 3: show speech bubble based on reply length.
  useEffect(() => {
    if (feedEvents.length === 0) return;
    const latest = feedEvents[0];
    if (!latest) return;
    if (latest.kind !== "reply") return;
    const speechBubbleDurationMs = Math.min(
      12_000,
      Math.max(5_500, 2_500 + latest.text.trim().length * 42),
    );
    const addTimer = window.setTimeout(() => {
      setSpeechAgentIds((prev) => new Set([...prev, latest.id]));
    }, 0);
    const timer = window.setTimeout(() => {
      setSpeechAgentIds((prev) => {
        const next = new Set(prev);
        next.delete(latest.id);
        return next;
      });
    }, speechBubbleDurationMs);
    return () => {
      window.clearTimeout(addTimer);
      window.clearTimeout(timer);
    };
  }, [feedEvents]);

  // E3 Idea 1: emoji mood reactions on feed events.
  useEffect(() => {
    if (feedEvents.length === 0) return;
    const latest = feedEvents[0];
    if (!latest) return;
    const emoji =
      latest.kind === "reply"
        ? "💬"
        : latest.text.includes("started")
          ? "💻"
          : "☕";
    const addTimer = window.setTimeout(() => {
      setMoodByAgentId((prev) => ({
        ...prev,
        [latest.id]: { emoji, ts: Date.now() },
      }));
    }, 0);
    const timer = window.setTimeout(() => {
      setMoodByAgentId((prev) => {
        const next = { ...prev };
        delete next[latest.id];
        return next;
      });
    }, 2500);
    return () => {
      window.clearTimeout(addTimer);
      window.clearTimeout(timer);
    };
  }, [feedEvents]);

  // E3 Idea 3: auto-clear spotlight after 2s.
  useEffect(() => {
    if (!spotlightAgentId) return;
    const timer = setTimeout(() => setSpotlightAgentId(null), 2000);
    return () => clearTimeout(timer);
  }, [spotlightAgentId]);

  const lastOfficeCenterSignalRef = useRef(officeCenterSignal);

  useEffect(() => {
    cameraPresetRef.current = overviewPreset;
  }, [overviewPreset]);

  useEffect(() => {
    if (officeCenterSignal === lastOfficeCenterSignalRef.current) return;
    lastOfficeCenterSignalRef.current = officeCenterSignal;
    cameraPresetRef.current = overviewPreset;
  }, [officeCenterSignal, overviewPreset]);

  return (
    <div className="relative w-full h-full bg-[#1a1008] font-mono text-white overflow-hidden">
      {/* 3D Canvas — fills everything. */}
      <div
        className="absolute inset-0"
        style={{
          cursor: spaceDown ? (spaceDragging ? "grabbing" : "grab") : undefined,
        }}
        onMouseDown={() => {
          if (spaceDown) setSpaceDragging(true);
        }}
        onMouseUp={() => setSpaceDragging(false)}
        onDoubleClick={() => orbitRef.current?.reset()}
      >
        {/*
          Key fixes vs previous version:
          1. `orthographic` prop + `camera` prop on Canvas → R3F creates the camera
             and it defaults to looking at origin, fixing the black screen.
          2. `CameraRig` explicitly calls camera.lookAt(0,0,0) after mount for safety.
          3. `GameLoop` only calls tick() with no setState → zero React re-renders per frame.
          4. Agent components read from `renderAgentsRef` via useFrame → pure Three.js mutations.
          5. Floor/walls render immediately (no Suspense). Only GLB models are suspended.
        */}
        {!immersiveOverlayActive ? (
          <Canvas
            key={canvasResetKey}
            orthographic
            dpr={[0.85, 1.5]}
            camera={{
              position: CAM_POS,
              zoom: cameraZoom,
              near: 0.1,
              far: 100,
            }}
            shadows={{ type: THREE.PCFShadowMap }}
            gl={{ antialias: true, powerPreference: "high-performance" }}
            style={{ width: "100%", height: "100%" }}
            onPointerUp={() => {
              if (drag.kind === "moving") setDrag({ kind: "idle" });
            }}
          >
            {/* Ensure camera looks at the active office target after mount. */}
            <CameraRig target={cameraTarget} />
            <AdaptiveDprController />

            {/* Orbit / pan / zoom controls — disabled while follow cam is active or while editing furniture. */}
            <OrbitControls
              ref={orbitRef}
              target={cameraTarget}
              enabled={followAgentId === null && (!editMode || spaceDown)}
              enableDamping
              dampingFactor={0.08}
              rotateSpeed={0.6}
              zoomSpeed={0.8}
              panSpeed={0.6}
              minZoom={25}
              maxZoom={120}
              maxPolarAngle={Math.PI / 2.2}
              enableRotate={!spaceDown}
              mouseButtons={{
                LEFT: spaceDown ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE,
                MIDDLE: THREE.MOUSE.DOLLY,
                RIGHT: THREE.MOUSE.PAN,
              }}
            />

            {/* Game loop — no React state, pure ref mutations. */}
            <SceneGameLoop tick={tick} />

            {/* New Idea 2: Camera preset animator. */}
            <CameraPresetAnimator
              presetRef={cameraPresetRef}
              orbitRef={orbitRef}
            />

            {/* Follow cam: third-person perspective camera trailing the selected agent. */}
            <FollowCamSystem
              followRef={followAgentIdRef}
              agentsRef={renderAgentsRef}
              agentLookupRef={renderAgentLookupRef}
            />

            {/* E3 Idea 3: Spotlight effect on agent chip click. */}
            <SceneSpotlightEffect
              agentId={spotlightAgentId}
              agentsRef={renderAgentsRef}
              agentLookupRef={renderAgentLookupRef}
            />

            {/* Keep office lighting static to avoid extra scene churn from ambience effects. */}
            <ambientLight intensity={0.72} color="#d8d4c8" />
            <directionalLight
              position={[8, 14, 6]}
              intensity={1.1}
              color="#f6f1e6"
              castShadow
              shadow-mapSize={[1024, 1024]}
              shadow-bias={-0.0002}
              shadow-normalBias={0.02}
            />
            <directionalLight
              position={[-5, 8, -4]}
              intensity={0.4}
              color="#7090ff"
            />

            {/* Floor + walls — always visible, no async loading. */}
            <SceneFloorAndWalls showRemoteOffice={remoteOfficeEnabled} />

            {/* Wall pictures — procedural, no async loading. */}
            <SceneWallPictures showRemoteOffice={remoteOfficeEnabled} />

            {/* Environment lighting — async, wrapped in its own Suspense so floor stays visible. */}
            <Suspense fallback={null}>
              <Environment preset="city" />
            </Suspense>

            {/* Furniture models — each loads its GLB asynchronously. */}
            <Suspense fallback={null}>
              {!editMode ? (
                <PrimitiveInstancedWallSegmentsModel items={wallItems} />
              ) : null}
              {!editMode ? (
                <InstancedFurnitureItemsModel
                  itemType="desk_cubicle"
                  items={deskItems}
                  onItemClick={handleDeskClick}
                />
              ) : null}
              {!editMode ? (
                <InstancedFurnitureItemsModel
                  itemType="chair"
                  items={chairItems}
                />
              ) : null}
              {furniture.map((item) =>
                item.type === "wall" ? (
                  editMode ? (
                    <PrimitiveWallSegmentModel
                      key={item._uid}
                      item={item}
                      isSelected={item._uid === selectedUid}
                      isHovered={item._uid === hoverUid}
                      editMode={editMode}
                      onPointerDown={handleFurniturePointerDown}
                      onPointerOver={handleFurniturePointerOver}
                      onPointerOut={handleFurniturePointerOut}
                    />
                  ) : null
                ) : item.type === "desk_cubicle" ? (
                  editMode ? (
                    <GenericFurnitureModel
                      key={item._uid}
                      item={item}
                      isSelected={item._uid === selectedUid}
                      isHovered={item._uid === hoverUid}
                      editMode={editMode}
                      onPointerDown={handleFurniturePointerDown}
                      onPointerOver={handleFurniturePointerOver}
                      onPointerOut={handleFurniturePointerOut}
                      onClick={handleDeskClick}
                    />
                  ) : null
                ) : item.type === "chair" ? (
                  editMode ? (
                    <GenericFurnitureModel
                      key={item._uid}
                      item={item}
                      isSelected={item._uid === selectedUid}
                      isHovered={item._uid === hoverUid}
                      editMode={editMode}
                      onPointerDown={handleFurniturePointerDown}
                      onPointerOver={handleFurniturePointerOver}
                      onPointerOut={handleFurniturePointerOut}
                      onClick={handleDeskClick}
                    />
                  ) : null
                ) : item.type === "door" ? (
                  <PrimitiveDoorModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    agentsRef={renderAgentsRef}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "round_table" ? (
                  <PrimitiveRoundTableModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "keyboard" ? (
                  <PrimitiveKeyboardModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "mouse" ? (
                  <PrimitiveMouseModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "trash" ? (
                  <PrimitiveTrashCanModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "mug" ? (
                  <PrimitiveMugModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "clock" ? (
                  <PrimitiveClockModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "prayer_rug" ? (
                  <PrayerRugModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "mihrab" ? (
                  <MihrabModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "wudu_station" ? (
                  <WuduStationModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "atm" ? (
                  <InteractiveAtmMachineModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "jukebox" ? (
                  <InteractiveJukeboxModel
                    key={item._uid}
                    item={item}
                    active={isJukeboxActive}
                    enabled={soundclawEnabled}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={
                      editMode ? handleDeskClick : () => onJukeboxInteract?.()
                    }
                  />
                ) : item.type === "phone_booth" ? (
                  <InteractivePhoneBoothModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    doorOpen={phoneBoothDoorOpen}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "server_rack" ? (
                  <InteractiveServerRackModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "server_terminal" ? (
                  <InteractiveServerTerminalModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "vending" ? (
                  <KitchenVendingMachineModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "sink" ? (
                  <KitchenSinkModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "dishwasher" ? (
                  <KitchenDishwasherModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "pingpong" ? (
                  <MachinePingPongTableModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "qa_terminal" ? (
                  <InteractiveQaTerminalModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "device_rack" ? (
                  <InteractiveDeviceRackModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "test_bench" ? (
                  <InteractiveTestBenchModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "treadmill" ? (
                  <InteractiveTreadmillModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "weight_bench" ? (
                  <InteractiveWeightBenchModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "dumbbell_rack" ? (
                  <InteractiveDumbbellRackModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "exercise_bike" ? (
                  <InteractiveExerciseBikeModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "rowing_machine" ? (
                  <InteractiveRowingMachineModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "kettlebell_rack" ? (
                  <InteractiveKettlebellRackModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "punching_bag" ? (
                  <InteractivePunchingBagModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "yoga_mat" ? (
                  <InteractiveYogaMatModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ) : item.type === "stove" ? (
                  <KitchenStoveModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "microwave" ? (
                  <KitchenMicrowaveModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : item.type === "wall_cabinet" ? (
                  <KitchenWallCabinetModel
                    key={item._uid}
                    item={item}
                    editMode={editMode}
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                  />
                ) : (
                  <GenericFurnitureModel
                    key={item._uid}
                    item={item}
                    isSelected={item._uid === selectedUid}
                    isHovered={item._uid === hoverUid}
                    editMode={editMode}
                    kanbanTaskCount={
                      item.type === "kanban_board"
                        ? kanbanDeskTaskCount
                        : undefined
                    }
                    onPointerDown={handleFurniturePointerDown}
                    onPointerOver={handleFurniturePointerOver}
                    onPointerOut={handleFurniturePointerOut}
                    onClick={handleDeskClick}
                  />
                ),
              )}
            </Suspense>

            {remoteLayoutFurniture.length > 0 ? (
              <ReadOnlyFurnitureClone furniture={remoteLayoutFurniture} />
            ) : null}

            {/* Removed standalone Jukebox as it's now in the furniture loop */}

            {/* Agents — purely imperative, driven by renderAgentsRef inside useFrame. */}
            {sceneAgents.map((agent) => {
              const isJanitor = "role" in agent && agent.role === "janitor";
              return (
                <AgentObjectModel
                  key={agent.id}
                  agentId={agent.id}
                  name={agent.name}
                  subtitle={"subtitle" in agent ? agent.subtitle ?? null : null}
                  status={agent.status}
                  color={agentColorMap.get(agent.id) ?? "#888"}
                  appearance={
                    "avatarProfile" in agent
                      ? (agent.avatarProfile ?? null)
                      : null
                  }
                  agentsRef={renderAgentsRef}
                  agentLookupRef={renderAgentLookupRef}
                  onHover={isJanitor ? undefined : handleAgentHover}
                  onUnhover={isJanitor ? undefined : handleAgentUnhover}
                  onClick={isJanitor ? undefined : handleAgentClick}
                  onContextMenu={isJanitor ? undefined : handleAgentContextMenu}
                  showSpeech={
                    isJanitor
                      ? false
                      : standupMeeting?.phase === "in_progress"
                        ? Boolean(standupSpeechTextByAgentId[agent.id])
                        : speechAgentIds.has(agent.id) ||
                          Boolean(streamingTextByAgentId[agent.id])
                  }
                  speechText={
                    isJanitor
                      ? null
                      : standupMeeting?.phase === "in_progress"
                        ? (standupSpeechTextByAgentId[agent.id] ?? null)
                        : (speechTextByAgentId[agent.id] ??
                            streamingTextByAgentId[agent.id] ??
                            null)
                  }
                  suppressSpeechBubble={
                    suppressSceneSpeechBubbles &&
                    standupMeeting?.currentSpeakerAgentId !== agent.id
                  }
                />
              );
            })}

            <ScenePingPongBall agentsRef={renderAgentsRef} />

            {/* New Idea 5: Agent color trails while walking. */}
            {trailMode ? (
              <AgentTrailSystem
                agentsRef={renderAgentsRef}
                colorMap={agentColorMap}
              />
            ) : null}

            {/* New Idea 7: Heatmap overlay when heatmap mode is active. */}
            {heatmapMode ? (
              <AgentHeatmapSystem
                agentsRef={renderAgentsRef}
                heatmapMode={heatmapMode}
                heatGridRef={heatGridRef}
              />
            ) : null}

            {/* Placement ghost. */}
            {editMode &&
              drag.kind === "placing" &&
              drag.itemType !== "wall" &&
              ghostPos && (
                <Suspense fallback={null}>
                  <FurniturePlacementGhost
                    itemType={drag.itemType}
                    position={ghostPos}
                  />
                </Suspense>
              )}
            {editMode &&
            drag.kind === "placing" &&
            drag.itemType === "wall" &&
            wallGhostItem ? (
              <PrimitiveWallSegmentModel
                item={wallGhostItem}
                isSelected={false}
                isHovered={false}
                editMode={false}
                onPointerDown={() => {}}
                onPointerOver={() => {}}
                onPointerOut={() => {}}
              />
            ) : null}
            {editMode &&
            drag.kind === "placing" &&
            drag.itemType === "door" &&
            ghostPos ? (
              <PrimitiveDoorModel
                item={{
                  _uid: "__door_ghost__",
                  type: "door",
                  x: worldToCanvas(ghostPos[0], ghostPos[2]).cx,
                  y: worldToCanvas(ghostPos[0], ghostPos[2]).cy,
                  w: DOOR_LENGTH,
                  h: DOOR_THICKNESS,
                }}
                isSelected={false}
                isHovered={false}
                editMode={false}
                onPointerDown={() => {}}
                onPointerOver={() => {}}
                onPointerOut={() => {}}
              />
            ) : null}

            {/* Floor raycaster for edit-mode interaction. */}
            <SceneFloorRaycaster
              enabled={editMode}
              onMove={handleFloorMove}
              onClick={handleFloorClick}
            />
          </Canvas>
        ) : null}
      </div>

      {/* Office menu — top left. Camera views, panels, and display toggles
          collapse into one dropdown so the scene chrome stays quiet. */}
      {!readOnly && !immersiveOverlayActive ? (
        <div className="absolute top-3 left-3 z-20 flex flex-col items-start gap-2">
          <div className="relative">
            <button
              type="button"
              onClick={() => setOfficeMenuOpen((prev) => !prev)}
              title="Office menu"
              aria-expanded={officeMenuOpen}
              aria-haspopup="menu"
              className={`h-7 flex items-center justify-center gap-1.5 rounded-md px-2 text-[10px] font-semibold uppercase tracking-[0.12em] transition-all backdrop-blur-sm border ${
                officeMenuOpen
                  ? "bg-[var(--accent)]/30 text-amber-300 border-amber-500/50"
                  : "bg-[var(--surface-soft)]/80 text-amber-500/60 border-amber-900/20 hover:bg-[var(--surface-hover)] hover:text-amber-400"
              }`}
            >
              <Menu size={12} />
              <span>Menu</span>
            </button>
            {officeMenuOpen ? (
              <>
                <div
                  className="fixed inset-0"
                  onClick={() => setOfficeMenuOpen(false)}
                  aria-hidden="true"
                />
                <div
                  role="menu"
                  className="absolute left-0 top-9 z-10 w-56 rounded-xl border border-amber-900/25 bg-[var(--surface)]/96 p-2 shadow-2xl backdrop-blur-sm"
                >
                  <div className="px-2 pb-1 pt-1 font-mono text-[9px] uppercase tracking-[0.2em] text-amber-500/50">
                    Camera
                  </div>
                  {(
                    [
                      {
                        key: "overview",
                        icon: <Maximize size={12} />,
                        title: "Overview",
                      },
                      {
                        key: "frontDesk",
                        icon: <Monitor size={12} />,
                        title: "Front desk",
                      },
                      {
                        key: "lounge",
                        icon: <Armchair size={12} />,
                        title: "Lounge",
                      },
                    ] as const
                  ).map(({ key, icon, title }) => (
                    <button
                      key={key}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        cameraPresetRef.current = CAMERA_PRESET_MAP[key];
                        setOfficeMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                    >
                      {icon}
                      <span>{title}</span>
                    </button>
                  ))}
                  {onToggleFloorNav || kanbanBoardItem ? (
                    <div className="mt-1 border-t border-amber-900/20 px-2 pb-1 pt-2 font-mono text-[9px] uppercase tracking-[0.2em] text-amber-500/50">
                      Panels
                    </div>
                  ) : null}
                  {onToggleFloorNav ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onToggleFloorNav();
                        setOfficeMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                    >
                      <Building2 size={12} />
                      <span>Building directory</span>
                      {floorNavOpen ? (
                        <span className="ml-auto rounded bg-[var(--accent)]/20 px-1 font-mono text-[9px] uppercase text-amber-300">
                          On
                        </span>
                      ) : null}
                    </button>
                  ) : null}
                  {kanbanBoardItem ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        openKanbanBoard(kanbanBoardItem);
                        setOfficeMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                    >
                      <SquareKanban size={12} />
                      <span>Kanban board</span>
                    </button>
                  ) : null}
                  <div className="mt-1 border-t border-amber-900/20 px-2 pb-1 pt-2 font-mono text-[9px] uppercase tracking-[0.2em] text-amber-500/50">
                    Display
                  </div>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={heatmapMode}
                    onClick={() => setHeatmapMode((p) => !p)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                  >
                    <MapIcon size={12} />
                    <span>Heatmap</span>
                    {heatmapMode ? (
                      <span className="ml-auto rounded bg-[var(--accent)]/20 px-1 font-mono text-[9px] uppercase text-amber-300">
                        On
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={trailMode}
                    onClick={() => setTrailMode((p) => !p)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                  >
                    <Maximize size={12} />
                    <span>Trails</span>
                    {trailMode ? (
                      <span className="ml-auto rounded bg-[var(--accent)]/20 px-1 font-mono text-[9px] uppercase text-amber-300">
                        On
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      toggleEdit();
                      setOfficeMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                  >
                    <Pencil size={12} />
                    <span>{editMode ? "Done editing" : "Edit office"}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onOpenSettings?.();
                      setOfficeMenuOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[11px] font-semibold text-amber-200/80 transition-colors hover:bg-[var(--surface-hover)] hover:text-amber-100"
                  >
                    <Settings2 size={12} />
                    <span>Settings</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
          {standupMeeting ? (
            <button
              type="button"
              onClick={() => setStandupBoardOpen(true)}
              className="rounded-xl border border-emerald-500/20 bg-[#0b1410]/90 px-3 py-2 text-left shadow-lg backdrop-blur-sm transition-colors hover:border-emerald-400/35 hover:bg-[#102017]/95"
            >
              <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-200/80">
                Standup
              </div>
              <div className="mt-1 text-[11px] font-semibold text-white/90">
                {standupMeeting.phase === "gathering"
                  ? "Gathering in meeting room."
                  : standupMeeting.phase === "in_progress"
                    ? `Speaking: ${standupSpeakerCard?.agentName ?? "Team"}`
                    : ""}
              </div>
              <div className="mt-1 font-mono text-[10px] text-white/50">
                {standupMeeting.arrivedAgentIds.length}/
                {standupMeeting.participantOrder.length} arrived
              </div>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Title — top center overlay. */}
      {!immersiveOverlayActive ? (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 flex flex-col items-center gap-2 pointer-events-none select-none z-10">
          <div className="flex items-center gap-3">
            <div className="h-px w-12 bg-gradient-to-r from-transparent to-amber-500/40" />
            {/* The office root sets font-mono for its terminal look; this line
                carries the product name, so it opts back into the hub's brand
                face (--font-display = Nexa) and reads as the same app. */}
            <span className="text-sm tracking-[0.3em] text-amber-300/80 font-bold uppercase font-[family-name:var(--font-display)]">
              {officeTitle}
            </span>
            <div className="h-px w-12 bg-gradient-to-l from-transparent to-amber-500/40" />
          </div>
        </div>
      ) : null}

      {/* Agent roster — compact top summary with overflow panel. */}
      {!readOnly && !immersiveOverlayActive ? (
        <div className="absolute top-10 left-1/2 z-20 -translate-x-1/2">
          <div className="flex items-center gap-2 rounded-full border border-amber-900/25 bg-[#1c1610]/92 px-2 py-2 shadow-lg backdrop-blur-sm">
            <div className="flex items-center -space-x-1.5">
              {compactRosterAgents.map((agent) => {
                const status = agentStatusLookup[agent.id];
                const isError = status?.isError ?? agent.status === "error";
                const working = status?.working ?? agent.status === "working";
                const isRemoteAgent = isRemoteOfficeAgentId(agent.id);
                const mood = moodByAgentId[agent.id];
                const dotClass = isError
                  ? "bg-red-400"
                  : working
                    ? "bg-green-400"
                    : "bg-yellow-400";
                return (
                  <button
                    key={agent.id}
                    type="button"
                    title={agent.name}
                    onMouseEnter={() => handleAgentHover(agent.id)}
                    onMouseLeave={handleAgentUnhover}
                    onClick={() => {
                      setSpotlightAgentId(agent.id);
                      if (!isRemoteAgent) {
                        onAgentEdit?.(agent.id);
                      }
                    }}
                    className={`relative flex h-8 w-8 items-center justify-center rounded-full border text-[9px] font-bold text-[#120e08] shadow transition-transform hover:-translate-y-0.5 ${
                      spotlightAgentId === agent.id
                        ? "border-amber-200/80 ring-2 ring-amber-200/20"
                        : "border-[#120e08] hover:border-amber-200/50"
                    }`}
                    style={{ backgroundColor: agent.color }}
                  >
                    {/* E3 Idea 1: Mood emoji float. */}
                    {mood ? (
                      <span
                        key={mood.ts}
                        className="absolute -top-6 left-1/2 -translate-x-1/2 text-sm pointer-events-none"
                        style={{
                          animation: "mood-float 2.5s ease-out forwards",
                        }}
                      >
                        {mood.emoji}
                      </span>
                    ) : null}
                    <span>{getAgentInitials(agent.name)}</span>
                    <span
                      className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border border-[#1c1610] ${dotClass}`}
                    />
                  </button>
                );
              })}
              {hiddenAgentCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setAgentRosterOpen(true)}
                  className="flex h-8 min-w-8 items-center justify-center rounded-full border border-amber-900/30 bg-[#120e08] px-2 text-[10px] font-semibold text-amber-200 transition-colors hover:border-amber-500/40 hover:text-white"
                >
                  +{hiddenAgentCount}
                </button>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => setAgentRosterOpen((prev) => !prev)}
              className="inline-flex items-center gap-2 rounded-full border border-amber-900/25 bg-black/20 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-amber-100 transition-colors hover:border-amber-500/35 hover:text-white"
            >
              <Users className="h-3.5 w-3.5" />
              <span>{agents.length}</span>
              <span className="hidden sm:inline">agents</span>
            </button>
          </div>

          {agentRosterVisible ? (
            <div className="absolute left-1/2 top-full mt-2 w-[min(92vw,560px)] -translate-x-1/2 rounded-2xl border border-amber-900/25 bg-[#120e08]/96 p-3 shadow-2xl backdrop-blur-sm">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div>
                  <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-amber-500/70">
                    Team roster
                  </div>
                  <div className="mt-1 text-sm font-semibold text-amber-100">
                    Compact view for larger fleets.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAgentRosterOpen(false)}
                  className="rounded-full border border-amber-900/25 p-2 text-amber-200 transition-colors hover:border-amber-500/35 hover:text-white"
                  aria-label="Close roster"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid max-h-[min(60vh,420px)] gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                {agents.map((agent) => {
                  const status = agentStatusLookup[agent.id];
                  const isError = status?.isError ?? agent.status === "error";
                  const working = status?.working ?? agent.status === "working";
                  const isRemoteAgent = isRemoteOfficeAgentId(agent.id);
                  const dotClass = isError
                    ? "bg-red-400"
                    : working
                      ? "bg-green-400"
                      : "bg-yellow-400";
                  const runCount = runCountByAgentId[agent.id] ?? 0;
                  return (
                    <div
                      key={agent.id}
                      className="flex items-center gap-2 rounded-xl border border-amber-900/20 bg-black/20 px-3 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSpotlightAgentId(agent.id);
                          if (!isRemoteAgent) {
                            onAgentEdit?.(agent.id);
                          }
                          setAgentRosterOpen(false);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <div
                          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-[#120e08]"
                          style={{ backgroundColor: agent.color }}
                        >
                          {getAgentInitials(agent.name)}
                          <span
                            className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border border-[#120e08] ${dotClass}`}
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-amber-100">
                            {agent.name}
                          </div>
                          <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-amber-500/70">
                            {isError ? "error" : working ? "working" : "idle"}
                            {isRemoteAgent ? " · remote" : ""}
                            {runCount > 0 ? ` · ${runCount} runs` : ""}
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        title={
                          followAgentId === agent.id
                            ? "Exit follow cam"
                            : "Follow cam"
                        }
                        onClick={() =>
                          setFollowAgentId((prev) =>
                            prev === agent.id ? null : agent.id,
                          )
                        }
                        className={`flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${
                          followAgentId === agent.id
                            ? "border-amber-200/30 bg-amber-100/10 text-white"
                            : "border-amber-900/20 text-white/60 hover:border-amber-500/35 hover:text-white"
                        }`}
                      >
                        <Camera size={12} />
                      </button>
                      <button
                        type="button"
                        title={
                          isRemoteAgent
                            ? "Remote office is view only"
                            : monitorAgentId === agent.id
                              ? "Close desk monitor"
                              : "Open desk monitor"
                        }
                        disabled={isRemoteAgent}
                        onClick={() => {
                          if (!isRemoteAgent) {
                            onMonitorSelect?.(
                              monitorAgentId === agent.id ? null : agent.id,
                            );
                          }
                        }}
                        className={`flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${
                          isRemoteAgent
                            ? "cursor-not-allowed border-white/10 text-white/25"
                            : monitorAgentId === agent.id
                              ? "border-emerald-300/30 bg-emerald-300/10 text-emerald-200"
                              : "border-amber-900/20 text-white/60 hover:border-emerald-400/30 hover:text-emerald-200"
                        }`}
                      >
                        <Monitor size={12} />
                      </button>
                      {onAgentDelete && !isRemoteAgent ? (
                        <button
                          type="button"
                          title="Delete agent"
                          onClick={() => {
                            onAgentDelete(agent.id);
                            setAgentRosterOpen(false);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-lg border border-red-900/30 text-red-300/70 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-200"
                        >
                          <Trash2 size={12} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Idea 1: Agent tooltip — shown when hovering an agent in the 3D scene. */}
      {!immersiveOverlayActive &&
        hoveredAgent &&
        (() => {
          const isError =
            hoveredAgentStatus?.isError ?? hoveredAgent.status === "error";
          const working =
            hoveredAgentStatus?.working ?? hoveredAgent.status === "working";
          return (
            <div className="absolute top-24 left-1/2 -translate-x-1/2 z-30 pointer-events-none select-none">
              <div className="flex items-center gap-3 bg-[#120e08]/95 backdrop-blur-sm border border-amber-800/30 rounded-lg px-4 py-2.5 shadow-xl">
                <div className="relative shrink-0">
                  <div
                    className="w-6 h-6 rounded-sm"
                    style={{ backgroundColor: hoveredAgent.color }}
                  />
                  <div
                    className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border border-[#120e08] ${
                      isError
                        ? "bg-red-400"
                        : working
                          ? "bg-green-400"
                          : "bg-yellow-400"
                    }`}
                  />
                </div>
                <div>
                  <div className="text-xs font-bold text-amber-100">
                    {hoveredAgent.name}
                  </div>
                  <div className="text-[10px] text-amber-600 uppercase tracking-widest">
                    {hoveredAgent.item}
                  </div>
                  {/* New Idea 8: last seen timestamp. */}
                  {(() => {
                    const ts = lastSeenByAgentId[hoveredAgent.id];
                    if (!ts || ts <= 0) return null;
                    const mins = Math.round((Date.now() - ts) / 60_000);
                    if (mins <= 0) return null;
                    return (
                      <div className="text-[9px] text-amber-700/70">
                        last active {mins}m ago
                      </div>
                    );
                  })()}
                </div>
                <div
                  className={`text-[9px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider ml-1 ${
                    isError
                      ? "bg-red-900/40 text-red-400 ring-1 ring-red-800/40"
                      : working
                        ? "bg-green-900/40 text-green-400 ring-1 ring-green-800/40"
                        : "bg-yellow-900/30 text-yellow-500 ring-1 ring-yellow-800/30"
                  }`}
                >
                  {isError ? "error" : working ? "working" : "idle"}
                </div>
              </div>
            </div>
          );
        })()}

      {/* Speech bubble image overlay — shows the actual image when an agent's reply contains one. */}
      {!immersiveOverlayActive &&
        (() => {
          const visibleImageAgentId = [...speechAgentIds].find(
            (id) => speechImageUrlByAgentId[id],
          );
          if (!visibleImageAgentId) return null;
          const agent = agents.find((a) => a.id === visibleImageAgentId);
          const imageUrl = speechImageUrlByAgentId[visibleImageAgentId];
          if (!imageUrl) return null;
          return (
            <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-30 pointer-events-none select-none">
              <div className="flex flex-col items-center gap-2 bg-[#120e08]/95 backdrop-blur-sm border border-amber-800/30 rounded-lg p-3 shadow-xl max-w-xs">
                {agent ? (
                  <div className="flex items-center gap-2 self-start">
                    <div
                      className="w-4 h-4 rounded-sm shrink-0"
                      style={{ backgroundColor: agent.color }}
                    />
                    <span className="text-[10px] font-bold text-amber-200 uppercase tracking-widest">
                      {agent.name}
                    </span>
                  </div>
                ) : null}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={imageUrl}
                  alt=""
                  className="rounded max-h-52 w-full object-contain border border-white/10"
                />
              </div>
            </div>
          );
        })()}

      {/* New Idea 1: Right-click context menu on agents. */}
      {!readOnly &&
        !immersiveOverlayActive &&
        contextMenu &&
        (() => {
          const agent = agents.find((a) => a.id === contextMenu.id);
          return (
            <div
              className="absolute z-50 bg-[#120e08] border border-amber-800/30 rounded-lg shadow-xl overflow-hidden"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="px-3 py-1.5 border-b border-amber-900/20">
                <span className="text-[10px] font-bold text-amber-500/70 uppercase tracking-widest">
                  {agent?.name}
                </span>
              </div>
              <button
                className="w-full flex items-center gap-2 px-3 py-2 text-xs text-amber-200/80 hover:bg-amber-900/20 transition-colors text-left"
                onClick={() => {
                  navigator.clipboard.writeText(contextMenu.id);
                  setContextMenu(null);
                }}
              >
                Copy ID
              </button>
            </div>
          );
        })()}

      {!immersiveOverlayActive && !editMode && selectedDeskActionItem ? (
        <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center">
          <div
            className="pointer-events-auto w-[320px] rounded-xl border border-amber-800/25 bg-[#120e08]/95 p-3 shadow-2xl backdrop-blur-sm"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-[10px] font-bold uppercase tracking-[0.22em] text-amber-500/70">
                Desk actions
              </div>
              <button
                type="button"
                onClick={() => {
                  setDeskActionUid(null);
                  setDeskAssignPickerOpen(false);
                }}
                className="rounded border border-amber-900/25 px-2 py-0.5 text-[10px] text-amber-200/70 transition-colors hover:border-amber-600/40 hover:text-amber-100"
              >
                Close
              </button>
            </div>
            <div className="mt-2 rounded-md border border-amber-900/20 bg-[#1a120b] px-2.5 py-2 text-[11px] text-amber-100/90">
              {selectedDeskActionAssignedAgent ? (
                <>
                  Assigned agent:{" "}
                  <span className="font-semibold text-white">
                    {selectedDeskActionAssignedAgent.name}
                  </span>
                  .
                </>
              ) : (
                "Assigned agent: Unassigned."
              )}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleGoToDesk}
                disabled={!selectedDeskActionAssignedAgentId}
                className="rounded-md border border-emerald-700/35 bg-emerald-900/20 px-2 py-2 text-[11px] font-semibold text-emerald-100 transition-colors hover:bg-emerald-800/30 disabled:cursor-not-allowed disabled:opacity-45"
              >
                Go to desk
              </button>
              <button
                type="button"
                onClick={() => setDeskAssignPickerOpen((prev) => !prev)}
                disabled={!onDeskAssignmentChange}
                className="rounded-md border border-amber-700/35 bg-amber-900/18 px-2 py-2 text-[11px] font-semibold text-amber-100 transition-colors hover:bg-amber-800/30 disabled:cursor-not-allowed disabled:opacity-45"
              >
                Assign agent
              </button>
            </div>
            {deskAssignPickerOpen && onDeskAssignmentChange ? (
              <div className="mt-2">
                <select
                  value={selectedDeskActionAssignedAgentId}
                  onChange={(event) => {
                    const nextAgentId = event.target.value.trim();
                    onDeskAssignmentChange(
                      selectedDeskActionItem._uid,
                      nextAgentId || null,
                    );
                  }}
                  className="w-full rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-2 text-[11px] text-amber-100 outline-none transition-colors focus:border-amber-500/50"
                >
                  <option value="">Unassigned desk.</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Follow cam HUD — shown while a third-person follow camera is active. */}
      {!immersiveOverlayActive &&
        followAgentId &&
        (() => {
          const followed = agents.find((a) => a.id === followAgentId);
          return (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-[#120e08]/90 backdrop-blur-sm border border-amber-700/40 rounded-full px-3 py-1 z-20 pointer-events-none select-none">
              <Camera size={10} className="text-amber-400" />
              <span className="text-[10px] font-bold text-amber-300 tracking-widest uppercase">
                {followed?.name ?? "Agent"}
              </span>
              <span className="text-[9px] text-amber-600/60">
                · click 📷 to exit
              </span>
            </div>
          );
        })()}

      {!immersiveOverlayActive &&
      githubReviewAgentId &&
      !githubCommandArrived ? (
        <div className="pointer-events-none absolute top-16 left-1/2 z-20 -translate-x-1/2">
          <div className="rounded-full border border-cyan-300/18 bg-[#06101f]/88 px-4 py-2 text-[11px] uppercase tracking-[0.22em] text-cyan-100/78 backdrop-blur-sm">
            Agent walking to the Code Review room.
          </div>
        </div>
      ) : null}

      {!immersiveOverlayActive && qaTestingAgentId && !qaCommandArrived ? (
        <div className="pointer-events-none absolute top-28 left-1/2 z-20 -translate-x-1/2">
          <div className="rounded-full border border-violet-300/20 bg-[#12091d]/88 px-4 py-2 text-[11px] uppercase tracking-[0.22em] text-violet-100/80 backdrop-blur-sm">
            Agent walking to the QA Lab.
          </div>
        </div>
      ) : null}

      {/* The monitor, standup board, and kanban board takeovers render in
          the parent screen (OfficeScreen); their state lives there and this
          component drives it via onMonitorSelect / onStandupBoardOpenChange /
          onActiveKanbanUidChange. */}

      {githubImmersive ? (
        <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(34,211,238,0.12),rgba(0,0,0,0.84))]" />
          <div className="absolute inset-x-0 top-0 h-[9vh] bg-[linear-gradient(180deg,rgba(1,5,16,0.98),rgba(1,5,16,0.75))]" />
          <div className="absolute inset-x-0 bottom-0 h-[11vh] bg-[linear-gradient(0deg,rgba(0,0,0,0.98),rgba(0,0,0,0.55))]" />
          <div className="absolute inset-y-0 left-0 w-[5vw] bg-black/94" />
          <div className="absolute inset-y-0 right-0 w-[5vw] bg-black/94" />
          <div className="absolute inset-[5vh_4.8vw_7vh_4.8vw] rounded-[34px] border border-cyan-300/16 bg-[#030815] shadow-[0_0_0_18px_rgba(1,5,16,0.96),0_0_0_22px_rgba(34,211,238,0.14),0_28px_110px_rgba(0,0,0,0.74)]" />
          <div className="absolute inset-[5.8vh_5.6vw_7.8vh_5.6vw] rounded-[26px] border border-cyan-300/12 bg-[#050d1d] shadow-[inset_0_0_0_1px_rgba(125,211,252,0.04)]" />
          <div className="pointer-events-auto absolute inset-[6vh_5.8vw_8vh_5.8vw] overflow-hidden rounded-[24px] bg-[#040a15]">
            <GithubImmersiveScreen
              agentName={
                githubReviewAgentId
                  ? (agents.find((agent) => agent.id === githubReviewAgentId)
                      ?.name ?? null)
                  : null
              }
              githubSkill={githubSkill}
              onOpenSetup={onOpenGithubSkillSetup}
            />
          </div>
          <div className="absolute bottom-[2vh] left-1/2 h-[2vh] w-[22vw] -translate-x-1/2 rounded-[999px] bg-[#061120] shadow-[0_0_0_1px_rgba(34,211,238,0.2)]" />
          <div className="pointer-events-auto absolute right-[5.2vw] top-[3.4vh]">
            <button
              type="button"
              onClick={() => {
                if (activeGithubTerminalUid) {
                  setActiveGithubTerminalUid(null);
                } else {
                  onGithubReviewDismiss?.();
                }
              }}
              aria-label="Close GitHub view"
              className="flex h-10 w-10 items-center justify-center rounded-full border border-cyan-300/20 bg-[#05111f]/82 text-[18px] leading-none text-cyan-100/78 backdrop-blur-sm transition-colors hover:border-cyan-200/40 hover:text-white"
            >
              X
            </button>
          </div>
        </div>
      ) : null}

      {qaImmersive ? (
        <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(167,139,250,0.14),rgba(0,0,0,0.88))]" />
          <div className="absolute inset-0 opacity-[0.08] [background-image:linear-gradient(rgba(255,255,255,0.14)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.14)_1px,transparent_1px)] [background-size:52px_52px]" />
          <div className="absolute inset-x-0 top-0 h-[10vh] bg-[linear-gradient(180deg,rgba(12,6,24,0.98),rgba(12,6,24,0.78))]" />
          <div className="absolute inset-x-0 bottom-0 h-[12vh] bg-[linear-gradient(0deg,rgba(6,2,18,0.98),rgba(6,2,18,0.58))]" />
          <div className="absolute inset-y-0 left-0 w-[6vw] bg-[#05030d]/94" />
          <div className="absolute inset-y-0 right-0 w-[6vw] bg-[#05030d]/94" />
          <div className="absolute inset-[6vh_6vw_8vh_6vw] rounded-[32px] border border-violet-300/18 bg-[#090411] shadow-[0_0_0_18px_rgba(8,4,18,0.96),0_0_0_22px_rgba(167,139,250,0.16),0_30px_110px_rgba(0,0,0,0.72)]" />
          <div className="pointer-events-auto absolute inset-[6.7vh_6.7vw_8.7vh_6.7vw] overflow-x-hidden overflow-y-auto overscroll-contain rounded-[24px] border border-violet-300/10 bg-[#0d0718]">
            <div className="absolute inset-0 bg-[linear-gradient(180deg,rgba(167,139,250,0.08),transparent_22%,transparent_78%,rgba(56,189,248,0.06))]" />
            <div className="absolute inset-0 opacity-[0.08] [background-image:repeating-linear-gradient(to_bottom,rgba(255,255,255,0.22)_0px,rgba(255,255,255,0.22)_1px,transparent_2px,transparent_4px)]" />
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_44%,rgba(0,0,0,0.22)_100%)]" />
            <div className="relative flex min-h-full flex-col text-white">
              <div className="sticky top-0 z-10 flex items-center justify-between border-b border-violet-300/10 bg-[#0d0718]/95 px-8 py-5 backdrop-blur-sm">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-[0.28em] text-violet-200/72">
                    QA Lab
                  </div>
                  <div className="mt-2 text-2xl font-semibold text-white/94">
                    Testing Console
                  </div>
                </div>
                <div className="rounded-full border border-emerald-400/20 bg-emerald-400/10 px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.24em] text-emerald-200/88">
                  Verifying Build
                </div>
              </div>
              <div className="grid flex-1 grid-cols-[1.4fr_1fr] gap-6 px-8 py-6">
                <div className="rounded-[22px] border border-violet-300/12 bg-black/26 p-5">
                  <div className="mb-4 flex items-center justify-between">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-violet-200/70">
                      Active Workflow
                    </div>
                    <div className="text-[11px] uppercase tracking-[0.22em] text-cyan-200/70">
                      QA Ready
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    {[
                      "Write tests",
                      "Run tests",
                      "Verify behavior",
                      "Reproduce bugs",
                      "Check if this works",
                      "Regression scan",
                    ].map((step) => (
                      <div
                        key={step}
                        className="rounded-2xl border border-white/8 bg-white/[0.03] px-4 py-3 text-white/82"
                      >
                        {step}
                      </div>
                    ))}
                  </div>
                  <div className="mt-5 rounded-[20px] border border-violet-300/12 bg-[#120d22]/88 p-4">
                    <div className="flex items-center justify-between">
                      <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-violet-200/70">
                        Pipeline Health
                      </div>
                      <div className="text-[11px] uppercase tracking-[0.22em] text-emerald-200/82">
                        Stable
                      </div>
                    </div>
                    <div className="mt-4 space-y-3">
                      {[
                        {
                          label: "Unit suite",
                          width: "92%",
                          tone: "from-emerald-400 to-cyan-400",
                        },
                        {
                          label: "Regression pass",
                          width: "78%",
                          tone: "from-cyan-400 to-violet-400",
                        },
                        {
                          label: "Device verification",
                          width: "66%",
                          tone: "from-violet-400 to-fuchsia-400",
                        },
                      ].map((bar) => (
                        <div key={bar.label}>
                          <div className="mb-1 flex items-center justify-between text-[11px] text-white/68">
                            <span>{bar.label}</span>
                            <span>{bar.width}</span>
                          </div>
                          <div className="h-2 rounded-full bg-white/8">
                            <div
                              className={`h-2 rounded-full bg-gradient-to-r ${bar.tone}`}
                              style={{ width: bar.width }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="mt-5 rounded-[20px] border border-cyan-300/12 bg-[#07111d]/86 p-4">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-cyan-200/72">
                      Assigned Agent
                    </div>
                    <div className="mt-2 text-lg font-semibold text-cyan-50">
                      {qaTestingAgentId
                        ? (agents.find((agent) => agent.id === qaTestingAgentId)
                            ?.name ?? "Agent")
                        : "QA Operator"}
                    </div>
                    <div className="mt-2 text-sm leading-6 text-cyan-50/72">
                      Running validation passes across the lab monitors and
                      connected test devices.
                    </div>
                  </div>
                </div>
                <div className="flex flex-col gap-4">
                  <div className="rounded-[22px] border border-violet-300/12 bg-black/26 p-5">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-violet-200/70">
                      Device Wall
                    </div>
                    <div className="mt-4 space-y-3">
                      {[
                        { label: "Web smoke tests", state: "online" },
                        { label: "Mobile repro pass", state: "online" },
                        { label: "Console verification", state: "online" },
                        { label: "Cross-device check", state: "queued" },
                      ].map(({ label, state }, index) => (
                        <div
                          key={label}
                          className="flex items-center justify-between rounded-2xl border border-white/8 bg-white/[0.03] px-4 py-3"
                        >
                          <div className="flex items-center gap-3">
                            <span
                              className={`h-2.5 w-2.5 rounded-full ${
                                index < 3 ? "bg-emerald-300" : "bg-amber-300"
                              }`}
                            />
                            <span className="text-sm text-white/82">
                              {label}
                            </span>
                          </div>
                          <span className="text-[11px] uppercase tracking-[0.22em] text-emerald-200/78">
                            {state}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="rounded-[22px] border border-cyan-300/12 bg-[#07111d]/88 p-5">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-cyan-200/72">
                      Live Findings
                    </div>
                    <div className="mt-4 space-y-3 text-sm">
                      {[
                        "Input validation mismatch on mobile settings view.",
                        "Repro path captured for flaky workspace sync issue.",
                        "Visual diff queued for monitor overlay transition.",
                      ].map((finding) => (
                        <div
                          key={finding}
                          className="rounded-2xl border border-cyan-300/10 bg-cyan-300/[0.04] px-4 py-3 text-cyan-50/78"
                        >
                          {finding}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="rounded-[22px] border border-amber-300/12 bg-[#161007]/88 p-5">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.24em] text-amber-200/72">
                      Suggested Prompts
                    </div>
                    <div className="mt-4 space-y-2 text-sm text-amber-50/78">
                      <div>`write tests`</div>
                      <div>`run tests`</div>
                      <div>`verify`</div>
                      <div>`reproduce`</div>
                      <div>`check if this works`</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div className="absolute bottom-[2.4vh] left-1/2 h-[1.8vh] w-[20vw] -translate-x-1/2 rounded-[999px] bg-[#12081e] shadow-[0_0_0_1px_rgba(167,139,250,0.24)]" />
          <div className="pointer-events-auto absolute right-[5.2vw] top-[3.4vh]">
            <button
              type="button"
              onClick={() => {
                if (activeQaTerminalUid) {
                  setActiveQaTerminalUid(null);
                } else {
                  onQaLabDismiss?.();
                }
              }}
              aria-label="Close QA lab view"
              className="flex h-10 w-10 items-center justify-center rounded-full border border-violet-300/20 bg-[#12091d]/82 text-[18px] leading-none text-violet-100/78 backdrop-blur-sm transition-colors hover:border-violet-200/40 hover:text-white"
            >
              X
            </button>
          </div>
        </div>
      ) : null}


      {phoneBoothImmersive &&
      effectivePhoneCallScenario &&
      effectivePhoneBoothAgentId ? (
        <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
          <div className="absolute inset-0 bg-black/45" />
          <div className="absolute inset-x-0 top-0 h-[8vh] bg-[linear-gradient(180deg,rgba(0,0,0,0.94),rgba(0,0,0,0.62))]" />
          <div className="absolute inset-x-0 bottom-0 h-[12vh] bg-[linear-gradient(0deg,rgba(0,0,0,0.96),rgba(0,0,0,0.58))]" />
          <div className="absolute inset-y-0 left-0 w-[7vw] bg-black/94" />
          <div className="absolute inset-y-0 right-0 w-[7vw] bg-black/94" />
          <div className="absolute inset-[7vh_8vw_10vh_8vw] rounded-[34px] border border-sky-300/18 bg-[#010617] shadow-[0_0_0_18px_rgba(1,6,23,0.96),0_0_0_22px_rgba(56,189,248,0.15),0_28px_100px_rgba(0,0,0,0.8)]" />
          <div className="absolute inset-[7.8vh_8.8vw_10.8vh_8.8vw] rounded-[24px] border border-sky-200/14 bg-[#020817] shadow-[inset_0_0_0_1px_rgba(125,211,252,0.04)]" />
          <div className="pointer-events-auto absolute inset-[8vh_9vw_11vh_9vw] overflow-hidden rounded-[22px] bg-[#020617]">
            <PhoneBoothImmersiveScreen
              scenario={effectivePhoneCallScenario}
              step={phoneCallStep}
              typedDigits={dialedDigits}
            />
          </div>
          <div className="absolute bottom-[4vh] left-1/2 h-[1.6vh] w-[16vw] -translate-x-1/2 rounded-full bg-[#07111f] shadow-[0_0_0_1px_rgba(56,189,248,0.22)]" />
          <div className="absolute bottom-[2vh] left-1/2 h-[2.2vh] w-[24vw] -translate-x-1/2 rounded-[999px] bg-[#07101c] shadow-[0_0_0_1px_rgba(56,189,248,0.18)]" />
          <div className="pointer-events-auto absolute right-[5.2vw] top-[3.4vh]">
            <button
              type="button"
              onClick={() => {
                if (phoneBoothAgentId) {
                  onPhoneCallComplete?.(phoneBoothAgentId);
                }
              }}
              aria-label="Close phone booth view"
              className="flex h-10 w-10 items-center justify-center rounded-full border border-sky-200/20 bg-[#03111f]/82 text-[18px] leading-none text-sky-50/78 backdrop-blur-sm transition-colors hover:border-sky-200/40 hover:text-white"
            >
              X
            </button>
          </div>
        </div>
      ) : null}

      {/* The ATM takeover renders in the parent screen (OfficeScreen); its
          uid state lives there and canvas clicks drive it via
          onActiveAtmUidChange. */}

      {/* Edit mode badge. */}
      {!immersiveOverlayActive && editMode && (
        <div className="absolute top-3 left-3 px-3 py-1 rounded-md bg-amber-500/90 text-[#1a1008] text-xs font-bold uppercase tracking-widest pointer-events-none z-10">
          Edit Mode
        </div>
      )}

      {!immersiveOverlayActive && editMode && selectedItem && (
        <div className="absolute top-12 right-16 w-64 rounded-lg border border-amber-800/30 bg-[#120e08]/95 p-3 shadow-xl backdrop-blur-sm z-20">
          <div className="mb-3 flex items-start justify-between gap-3">
            <div>
              <div className="text-[10px] font-bold uppercase tracking-[0.22em] text-amber-500/65">
                Selected
              </div>
              <div className="mt-1 text-xs font-semibold text-amber-100">
                {PALETTE.find((entry) => entry.type === selectedItem.type)
                  ?.label ??
                  resolveItemTypeKey(selectedItem).replaceAll("_", " ")}
              </div>
              <div className="mt-1 text-[10px] text-amber-500/55">
                rot {Math.round(selectedItem.facing ?? 0)} deg · lift{" "}
                {(selectedItem.elevation ?? 0).toFixed(2)}
              </div>
            </div>
            <button
              onClick={closeSelectedEditor}
              title="Close object editor"
              className="flex h-7 w-7 items-center justify-center rounded-md border border-amber-800/25 bg-[#1c1610] text-amber-300/80 transition-colors hover:bg-[#261e16] hover:text-amber-200"
            >
              <X size={12} />
            </button>
          </div>
          <div className="mb-3">
            <div className="mb-2 text-[10px] font-bold uppercase tracking-[0.22em] text-amber-500/65">
              Move
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <div />
              <button
                onClick={() => moveSelectedItem(0, -SNAP_GRID)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Forward
              </button>
              <div />
              <button
                onClick={() => moveSelectedItem(-SNAP_GRID, 0)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Left
              </button>
              <button
                onClick={() => moveSelectedItem(0, 0, ELEVATION_STEP)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Up
              </button>
              <button
                onClick={() => moveSelectedItem(SNAP_GRID, 0)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Right
              </button>
              <div />
              <button
                onClick={() => moveSelectedItem(0, SNAP_GRID)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Back
              </button>
              <div />
              <div />
              <button
                onClick={() => moveSelectedItem(0, 0, -ELEVATION_STEP)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                Down
              </button>
              <div />
            </div>
          </div>
          <div>
            <div className="mb-2 text-[10px] font-bold uppercase tracking-[0.22em] text-amber-500/65">
              Rotate
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                onClick={() => rotateSelectedItem(-ROTATION_STEP_DEG)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                -15 deg
              </button>
              <button
                onClick={() => rotateSelectedItem(ROTATION_STEP_DEG)}
                className="rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/85 hover:bg-[#261e16]"
              >
                +15 deg
              </button>
            </div>
            <div className="mt-2 text-[10px] text-amber-500/50">
              Arrows move on the floor. PageUp and PageDown lift. [ and ]
              rotate.
            </div>
          </div>
          {selectedItem.type === "desk_cubicle" ? (
            <div className="mt-3 border-t border-amber-900/20 pt-3">
              <div className="mb-2 text-[10px] font-bold uppercase tracking-[0.22em] text-amber-500/65">
                Desk Assignment
              </div>
              <select
                value={selectedDeskAssignmentAgentId}
                onChange={(event) => {
                  const nextAgentId = event.target.value.trim();
                  onDeskAssignmentChange?.(
                    selectedItem._uid,
                    nextAgentId || null,
                  );
                }}
                className="w-full rounded-md border border-amber-800/25 bg-[#1c1610] px-2 py-2 text-[11px] text-amber-100 outline-none transition-colors focus:border-amber-500/50"
              >
                <option value="">Unassigned desk.</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <div className="mt-2 text-[10px] text-amber-500/50">
                Assigning a desk makes `target: desk` route that agent here.
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* Object Drawer — bottom right above toolbar when open. */}
      {!immersiveOverlayActive && editMode && drawerOpen && !selectedItem && (
        <div className="absolute bottom-14 right-3 w-52 max-h-[calc(100vh-100px)] overflow-y-auto rounded-lg bg-[#1c1610]/95 border border-amber-800/20 p-3 shadow-xl backdrop-blur-sm z-20">
          <div className="text-[10px] text-amber-500/70 font-bold uppercase tracking-widest mb-3">
            Objects
          </div>
          <div className="grid grid-cols-2 gap-2">
            {PALETTE.map((entry) => (
              <button
                key={entry.type}
                onClick={() => startPlacing(entry.type)}
                className={`flex flex-col items-center gap-1 p-2 rounded-md border transition-all text-center ${
                  drag.kind === "placing" &&
                  (drag as { kind: "placing"; itemType: string }).itemType ===
                    entry.type
                    ? "bg-amber-500/20 border-amber-500/50 text-amber-300"
                    : "bg-[#120e08] border-amber-900/15 text-amber-200/70 hover:bg-[#261e16] hover:border-amber-800/30"
                }`}
              >
                <span className="text-lg leading-none">{entry.icon}</span>
                <span className="text-[9px] font-semibold uppercase tracking-wider leading-tight">
                  {entry.label}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Toolbar — top right. */}
      {!readOnly && !immersiveOverlayActive ? (
        <div className="absolute top-3 right-3 flex items-center gap-2 z-20">
          {remoteOfficeEnabled &&
          (remoteOfficeSourceKind === "presence_endpoint"
            ? remoteOfficePresenceUrl.trim().length > 0
            : remoteOfficeGatewayUrl.trim().length > 0) ? (
            <button
              onClick={() => onOpenSettings?.()}
              title={remoteOfficeStatusText}
              className="flex h-7 items-center justify-center gap-1 rounded-md border border-white/15 bg-[#120e08]/92 px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-white/75 transition-all backdrop-blur-sm hover:border-cyan-400/45 hover:text-cyan-100"
            >
              <span>{remoteOfficeLabel}</span>
            </button>
          ) : null}
          {onAddAgent ? (
            <button
              onClick={onAddAgent}
              title="Add agent"
              className="flex h-7 items-center justify-center gap-1 rounded-md border border-cyan-500/35 bg-[#071018]/92 px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-cyan-200 transition-all backdrop-blur-sm hover:border-cyan-400/55 hover:text-white"
            >
              <UserPlus size={12} />
              <span>Add</span>
            </button>
          ) : null}
          <div
            className={`flex h-7 items-center rounded-md border px-2 text-[10px] font-mono uppercase tracking-[0.12em] ${
              gatewayStatus === "connected"
                ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-100"
                : gatewayStatus === "connecting"
                  ? "border-amber-400/25 bg-amber-500/10 text-amber-100"
                  : "border-rose-400/25 bg-rose-500/10 text-rose-100"
            }`}
            title={`Runtime: ${activeAdapterType} (${gatewayStatus})`}
          >
            {activeAdapterType} • {gatewayStatus}
          </div>
          {editMode && (
            <>
              {drag.kind === "placing" && (
                <span className="text-[10px] text-amber-400/70">
                  {drag.itemType === "wall"
                    ? wallDrawStart
                      ? "Click the end point to finish the wall."
                      : "Click a start point, then click again to finish the wall."
                    : "Click floor to place. Esc cancels."}
                </span>
              )}
              <button
                onClick={handleReset}
                className="px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider bg-[#2a1e14]/90 text-amber-400/60 border border-amber-800/20 hover:bg-[#3a2a1a] backdrop-blur-sm"
              >
                Reset
              </button>
              {selectedUid && (
                <button
                  onClick={handleDelete}
                  className="px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider bg-red-900/40 text-red-400 border border-red-800/30 hover:bg-red-900/60 backdrop-blur-sm"
                >
                  Delete
                </button>
              )}
              <button
                onClick={() => setDrawerOpen((p) => !p)}
                className="px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider bg-[#2a1e14]/90 text-amber-400 border border-amber-800/30 hover:bg-[#3a2a1a] backdrop-blur-sm"
              >
                {drawerOpen ? "Hide Objects" : "Show Objects"}
              </button>
              <button
                onClick={toggleEdit}
                title="Done editing"
                className="flex items-center gap-1 px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider bg-amber-500/25 text-amber-300 border border-amber-500/50 hover:bg-amber-500/35 backdrop-blur-sm"
              >
                <Check size={12} strokeWidth={2.5} />
                Done
              </button>
            </>
          )}
        </div>
      ) : null}
      {/* The studio settings modal renders in the parent screen
          (OfficeScreen); the toolbar and office menu open it through
          onOpenSettings. */}

      {!immersiveOverlayActive ? (
        <>
          {/* Ideas 3 + 6 + 8: Mini status bar — bottom left. */}
          <div className="absolute bottom-3 left-3 flex flex-col items-start gap-1.5 z-10 pointer-events-none select-none">
            {/* Idea 3: Activity feed entries — newest on bottom. */}
            {statusFeedEvents
              .slice(0, 4)
              .reverse()
              .map((ev) => (
                <div
                  key={`${ev.id}-${ev.ts}`}
                  className="flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-full px-3 py-1 text-[10px] font-mono"
                >
                  <span className="text-amber-400/80 font-semibold">{ev.name}</span>
                  <span className="text-amber-600/70">{ev.text}</span>
                </div>
              ))}
            {/* Ideas 6 + 8: Gateway status, agent counts, vibe score. */}
            <div className="flex items-center gap-3 bg-black/60 backdrop-blur-sm rounded-full px-3 py-1 text-[10px] font-mono">
              <span className="text-amber-500/60">
                {agents.filter((a) => a.status === "working").length} working
              </span>
              <span className="opacity-30">·</span>
              <span className="text-amber-500/60">
                {agents.filter((a) => a.status === "idle").length} idle
              </span>
              <span className="opacity-30">·</span>
              <span className="text-amber-500/60">
                {agents.filter((a) => a.status === "error").length} error
              </span>
              {/* New Idea 6: Vibe score with animated EQ bars. */}
              {(() => {
                const workingCount = agents.filter(
                  (a) => a.status === "working",
                ).length;
                const ratio = workingCount / Math.max(agents.length, 1);
                const label =
                  ratio < 0.2 ? "quiet" : ratio < 0.6 ? "active" : "buzzing";
                const animDur = ratio < 0.2 ? "1.8s" : ratio < 0.6 ? "1s" : "0.5s";
                return (
                  <>
                    <span className="opacity-30">·</span>
                    <span
                      className="flex items-end gap-px h-3"
                      style={{ ["--eq-dur" as string]: animDur }}
                    >
                      {[0.6, 1, 0.7].map((h, i) => (
                        <span
                          key={i}
                          className="w-[3px] bg-amber-500/60 rounded-sm"
                          style={{
                            height: `${h * 100}%`,
                            animation: `eq-bar ${animDur} ${i * 0.15}s infinite ease-in-out alternate`,
                          }}
                        />
                      ))}
                    </span>
                    <span className="text-amber-500/50">{label}</span>
                  </>
                );
              })()}
              {!editMode && !spaceDown && (
                <>
                  <span className="opacity-30">·</span>
                  <span className="text-amber-400/40">
                    drag · scroll · space+drag · dbl-click
                  </span>
                </>
              )}
              {spaceDown && (
                <>
                  <span className="opacity-30">·</span>
                  <span className="text-amber-300/80">pan mode</span>
                </>
              )}
            </div>
          </div>
        </>
      ) : null}
      <style>{`
        @keyframes eq-bar {
          from { transform: scaleY(0.3); }
          to   { transform: scaleY(1); }
        }
        @keyframes mood-float {
          0%   { transform: translateX(-50%) translateY(0px); opacity: 1; }
          100% { transform: translateX(-50%) translateY(-28px); opacity: 0; }
        }
      `}</style>
    </div>
  );
}
