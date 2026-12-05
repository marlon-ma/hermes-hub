"use client";

/**
 * Musalla (prayer room) furniture.
 *
 * Everything here is procedural geometry rather than a .glb, for two reasons:
 * the bundled model kit has nothing resembling a prayer rug or a mihrab, and
 * its licensing is unresolved upstream (see claw3d/HUB_NOTES.md) — so adding a
 * culturally significant room on top of that set would be the wrong dependency
 * to take. Boxes and cylinders cost nothing and stay ours.
 *
 * Orientation is symbolic, not geographic: rugs and the niche face the same
 * wall so the room reads as a prayer space, without the office pretending to
 * know true qibla from a 3D scene that has no real-world bearing.
 */

import { getItemRotationRadians, toWorld } from "@/features/retro-office/core/geometry";
import type { BasicFurnitureModelProps } from "@/features/retro-office/objects/types";

/** Shared pointer wiring: identical to the other primitives in this folder. */
const editHandlers = (
  { item, onPointerDown, onPointerOver, onPointerOut, editMode }: BasicFurnitureModelProps,
) => ({
  onPointerDown: (event: { stopPropagation: () => void }) => {
    if (!editMode) return;
    event.stopPropagation();
    onPointerDown?.(item._uid);
  },
  onPointerOver: (event: { stopPropagation: () => void }) => {
    if (!editMode) return;
    event.stopPropagation();
    onPointerOver?.(item._uid);
  },
  onPointerOut: (event: { stopPropagation: () => void }) => {
    if (!editMode) return;
    event.stopPropagation();
    onPointerOut?.();
  },
});

/**
 * A prayer rug: a low mat with a woven border and a mihrab arch woven into the
 * head end, which is what makes it read as a prayer rug rather than a yoga mat.
 * `item.color` picks the field colour so a row of rugs is not uniform.
 */
export function PrayerRugModel(props: BasicFurnitureModelProps) {
  const { item } = props;
  const [wx, , wz] = toWorld(item.x, item.y);
  const rotY = getItemRotationRadians(item);
  const field = item.color ?? "#1f6f5c";
  const length = 0.86;
  const width = 0.52;

  return (
    <group position={[wx, 0, wz]} rotation={[0, rotY, 0]} {...editHandlers(props)}>
      {/* Border, then the inset field, so the rug has a woven edge. */}
      <mesh position={[0, 0.006, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[width, length]} />
        <meshStandardMaterial color="#0e3b31" roughness={0.95} metalness={0.02} />
      </mesh>
      <mesh position={[0, 0.008, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[width * 0.86, length * 0.9]} />
        <meshStandardMaterial color={field} roughness={0.96} metalness={0.02} />
      </mesh>
      {/* The arch at the head end — two uprights and a rounded crown. */}
      <mesh position={[-width * 0.13, 0.01, -length * 0.26]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[0.02, 0.16]} />
        <meshStandardMaterial color="#e8d8a8" roughness={0.9} />
      </mesh>
      <mesh position={[width * 0.13, 0.01, -length * 0.26]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[0.02, 0.16]} />
        <meshStandardMaterial color="#e8d8a8" roughness={0.9} />
      </mesh>
      <mesh position={[0, 0.01, -length * 0.35]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.115, 0.135, 16, 1, Math.PI, Math.PI]} />
        <meshStandardMaterial color="#e8d8a8" roughness={0.9} />
      </mesh>
    </group>
  );
}

/**
 * The mihrab: an arched niche recessed into the wall the room faces. It is the
 * room's orientation marker — the rugs line up with it.
 */
export function MihrabModel(props: BasicFurnitureModelProps) {
  const { item } = props;
  const [wx, , wz] = toWorld(item.x, item.y);
  const rotY = getItemRotationRadians(item);

  return (
    <group position={[wx, 0, wz]} rotation={[0, rotY, 0]} {...editHandlers(props)}>
      {/* Recess panel: a darker inset so the niche reads as depth on the wall. */}
      <mesh position={[0, 0.42, 0.02]} castShadow>
        <boxGeometry args={[0.46, 0.84, 0.05]} />
        <meshStandardMaterial color="#123a33" roughness={0.9} metalness={0.05} />
      </mesh>
      {/* Arch crown. */}
      <mesh position={[0, 0.84, 0.03]}>
        <cylinderGeometry args={[0.23, 0.23, 0.05, 18, 1, false, 0, Math.PI]} />
        <meshStandardMaterial color="#123a33" roughness={0.9} metalness={0.05} />
      </mesh>
      {/* Gold trim around the opening. */}
      <mesh position={[0, 0.42, 0.052]}>
        <boxGeometry args={[0.5, 0.86, 0.012]} />
        <meshStandardMaterial color="#c9a227" roughness={0.5} metalness={0.55} />
      </mesh>
      <mesh position={[0, 0.84, 0.055]}>
        <cylinderGeometry args={[0.25, 0.25, 0.012, 18, 1, false, 0, Math.PI]} />
        <meshStandardMaterial color="#c9a227" roughness={0.5} metalness={0.55} />
      </mesh>
    </group>
  );
}

/**
 * Wudu station: a low washing bench with taps, for ablution before prayer.
 * Placed by the door so it is passed on the way in.
 */
export function WuduStationModel(props: BasicFurnitureModelProps) {
  const { item } = props;
  const [wx, , wz] = toWorld(item.x, item.y);
  const rotY = getItemRotationRadians(item);

  return (
    <group position={[wx, 0, wz]} rotation={[0, rotY, 0]} {...editHandlers(props)}>
      {/* Basin counter. */}
      <mesh position={[0, 0.3, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.62, 0.08, 0.3]} />
        <meshStandardMaterial color="#8fa6a0" roughness={0.55} metalness={0.15} />
      </mesh>
      {/* Two basins sunk into the counter. */}
      {[-0.15, 0.15].map((offsetX) => (
        <mesh key={`basin-${offsetX}`} position={[offsetX, 0.33, 0]}>
          <cylinderGeometry args={[0.08, 0.06, 0.05, 14]} />
          <meshStandardMaterial color="#e6efec" roughness={0.35} metalness={0.1} />
        </mesh>
      ))}
      {/* Taps. */}
      {[-0.15, 0.15].map((offsetX) => (
        <mesh key={`tap-${offsetX}`} position={[offsetX, 0.42, -0.1]}>
          <cylinderGeometry args={[0.012, 0.012, 0.16, 8]} />
          <meshStandardMaterial color="#b9c4c1" roughness={0.3} metalness={0.7} />
        </mesh>
      ))}
      {/* Supporting plinth. */}
      <mesh position={[0, 0.13, 0]} castShadow>
        <boxGeometry args={[0.58, 0.26, 0.24]} />
        <meshStandardMaterial color="#4a5a56" roughness={0.85} metalness={0.05} />
      </mesh>
    </group>
  );
}
