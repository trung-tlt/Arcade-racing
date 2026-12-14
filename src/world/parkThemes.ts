/** What differs between the maps drawn by `ParkCircuit` (Map 9 Albert Park, Map 10 Shanghai Jiading). Pure data. */
import { GROUND_Y, SKYLINE_M, WATER_Y, albertWindowFor, placedYaw } from './albertLayout';
import type { OsmBuilding } from './marinaLayout';
import { keepShanghaiBuilding, shanghaiWindowFor } from './shanghaiLayout';
import { silverstoneBuildings, silverstoneWindowFor, venueRects } from './silverstoneLayout';
import type { SuzukaPlacements, WindowCfg } from './suzukaLayout';

export interface ParkTheme {
  /** Track id: the scene group's name and the data files in `/assets/tracks/`. */
  id: string;
  groundY: number;
  waterY: number;
  skylineM: number;
  windowFor(model: string): WindowCfg;
  placedYaw(model: string, rotY: number): number;
  keepBuilding(b: OsmBuilding): boolean;
  /** Replaces `keepBuilding`: picks and heightens the footprints to extrude (it sees the placements). */
  prepareBuildings?(list: readonly OsmBuilding[], placements: SuzukaPlacements): OsmBuilding[];
  /** Models baked per material into chunks (the rest are instanced in a window round the camera). */
  baked: RegExp;
  /** Placement groups kept off the carriageway. */
  offRoadGroups: readonly string[];
  tex: {
    grass: string;
    edge: string;
    glass: string;
    resi: string;
    farm?: string;
    skylineRing?: string;
    /** Autumn countryside (Map 11): a texture per crop, the woodland floor, roof tiles and the mist sprite. */
    plough?: string;
    stubble?: string;
    wheat?: string;
    woods?: string;
    roof?: string;
    mist?: string;
  };
  /** Land-use types drawn as grass (the rest is paved). */
  greenLanduse?: readonly string[];
  /** Low mist banks over the outer fields (Map 11): how many. */
  mistBanks?: number;
  water: { reflect: number; plain: string };
  /** Metres beyond the carriageway edge. `outside*`: the outer side of a bend. */
  runoff: {
    verge: 'grass' | 'asphalt';
    vergeM: number;
    outsideAsphaltM: number;
    gravelM: number;
    bigGravelM: number;
    bigCorners: RegExp;
  };
}

const VENUE =
  'pit_building|pit_wall|transporter|main_stage|marquee|food_truck|toilets|big_screen|tv_tower|corner_sign|distance_board|entry_gate|overpass|marshal_post';

export const ALBERT_THEME: ParkTheme = {
  id: 'albert_park',
  groundY: GROUND_Y,
  waterY: WATER_Y,
  skylineM: SKYLINE_M,
  windowFor: albertWindowFor,
  placedYaw,
  keepBuilding: () => true,
  baked: new RegExp(`${VENUE}|stand_|hospitality|paddock_tent|first_aid|info_booth|boatshed|ferris_wheel`),
  offRoadGroups: ['gates', 'amenities', 'fanzone', 'paddock', 'hospitality', 'trees', 'crowd', 'lake', 'trams'],
  tex: {
    grass: 'textures/ap_grass.png',
    edge: 'textures/ap_bluestone.png',
    glass: 'textures/ap_win_glass.png',
    resi: 'textures/ap_win_resi.png',
  },
  water: { reflect: 0x1d4a5c, plain: '#2C5B6C' },
  runoff: {
    verge: 'grass',
    vergeM: 6.4,
    outsideAsphaltM: 5.4,
    gravelM: 14,
    bigGravelM: 26,
    bigCorners: /^T(1|3|6|9|11|13)\b/,
  },
};

export const SHANGHAI_THEME: ParkTheme = {
  id: 'shanghai_jiading',
  groundY: 4,
  waterY: 3,
  skylineM: SKYLINE_M,
  windowFor: shanghaiWindowFor,
  placedYaw: (_model, rotY) => rotY,
  keepBuilding: keepShanghaiBuilding,
  baked: new RegExp(`${VENUE}|stand_|grandstand|wing_bridge|team_pavilion|plaza_sculpture`),
  offRoadGroups: ['gates', 'amenities', 'fanzone', 'paddock', 'trees', 'crowd', 'city', 'screens'],
  tex: {
    grass: 'textures/sh_grass.png',
    edge: 'textures/ap_bluestone.png',
    glass: 'textures/sh_glass.png',
    resi: 'textures/sh_resi.png',
    farm: 'textures/sh_farm.png',
    skylineRing: 'textures/sh_skyline_far.png',
  },
  water: { reflect: 0x2a4a48, plain: '#3E605C' },
  runoff: {
    verge: 'asphalt',
    vergeM: 12.4,
    outsideAsphaltM: 12,
    gravelM: 22,
    bigGravelM: 40,
    bigCorners: /^T(1|6|11|14)\b/,
  },
};

export const SILVERSTONE_THEME: ParkTheme = {
  id: 'silverstone_airfield',
  groundY: 3,
  waterY: 2.3,
  skylineM: SKYLINE_M,
  windowFor: silverstoneWindowFor,
  placedYaw: (_model, rotY) => rotY,
  keepBuilding: () => true,
  prepareBuildings: (list, placements) => silverstoneBuildings(list, venueRects(placements)),
  baked: new RegExp(
    `${VENUE}|stand_|hospitality|wing_pit_building|airfield_hangar|watch_office|toilets|first_aid|info_booth`,
  ),
  offRoadGroups: [
    'amenities',
    'fanzone',
    'paddock',
    'hospitality',
    'trees',
    'crowd',
    'camp',
    'farm',
    'hedges',
    'screens',
  ],
  tex: {
    grass: 'textures/sv_grass.png',
    edge: 'textures/ap_bluestone.png',
    glass: 'textures/sv_glass.png',
    resi: 'textures/sv_brick.png',
    farm: 'textures/sv_plough.png',
    skylineRing: 'textures/sv_far_hills.png',
    plough: 'textures/sv_plough.png',
    stubble: 'textures/sv_stubble.png',
    wheat: 'textures/sv_wheat.png',
    woods: 'textures/sv_forest_floor.png',
    roof: 'textures/sv_roof.png',
    mist: 'textures/fx_mist.png',
  },
  greenLanduse: ['grass', 'meadow'],
  mistBanks: 40,
  water: { reflect: 0x4a5a58, plain: '#56655F' },
  runoff: {
    verge: 'grass',
    vergeM: 8,
    outsideAsphaltM: 6,
    gravelM: 16,
    bigGravelM: 30,
    bigCorners: /^T(1|6|9|15|16)\b/,
  },
};
