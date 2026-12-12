// 平台全局配置 —— 业务方可直接改这里的常量
export const APP_TITLE = "铜山古城数字孪生平台"
export const APP_VERSION = "原型 v0.2"

// 三维瓦片。优化结果在 H:\tongshan-3dtiles-opt，开发服务器把它挂到 /3dtiles/tongshan-opt。
// 原来的 11GB 瓦片仍是 ./3dtiles/tongshan/tileset.json，可用 ?tileset= 临时换回。
// 生产部署把该目录放到 Nginx 的 /3dtiles/tongshan-opt，或设置 VITE_TILESET_PATH。
export const TILESET_PATH =
  (import.meta.env.VITE_TILESET_PATH as string | undefined) ?? "./3dtiles/tongshan-opt/tileset.json"

// 单元边界数据
export const UNITS_URL = "./data/units-optimized.geojson"

// 建筑基底数据（由 CAD 闭合多段线提取，见 _work/cad_buildings/extract_buildings.py）
export const BUILDINGS_URL = "./data/buildings.geojson"

// 模型覆盖城镇中心（EPSG:4548 -> WGS84），用于初始相机与垂直偏移计算
export const HOME_CENTER = { lon: 117.529519, lat: 23.737031 }

// 初始相机高度（米）
export const HOME_HEIGHT = 620

// 以古城中心为球心限制相机活动范围（米），覆盖全城及近岸。
export const CITY_CAMERA_RADIUS = 1500

// 模型整体高程偏移（米）：实测模型地表位于椭球面以下约 30 m，
// 抬升 +30 m 后建筑坐落于 OSM 底图平面，单元色块回到地面（不再罩住屋顶）。
export const Z_OFFSET_DEFAULT = 30

// 相机最低俯角（度）：侧视过平时，倾斜摄影模型在掠射角下会把远处纹理拉成横向条纹。
// 限制 pitch 不高于 -15°（至少向下看 15°），可避免对岸出现拉伸条带。
export const CAMERA_MIN_PITCH_DEG = -15

// 近距离自动隐藏卫星底图的高度阈值（米）：
// 模型地表局部低于椭球面，拉近后卫星球面会浮到模型上方；低于该高度只显示模型，
// 远景仍保留卫星影像。恢复显示带回差，避免阈值附近闪烁。
export const GLOBE_HIDE_BELOW_HEIGHT = 250

// 瓦片调度：屏幕误差 16 才允许拉到 L20–L22 细层。64 会把近景停在模糊父层。
// 跳级避免把 L15–L19 逐层下完；中心区域保持细层，远处略放松。
export const TILESET_MAX_SSE = 16
export const TILESET_CACHE_BYTES = 1024 * 1024 * 1024
export const TILESET_MAX_CACHE_OVERFLOW_BYTES = 2 * 1024 * 1024 * 1024
export const TILESET_SKIP_LOD = true

// 底图：satellite（Esri 卫星影像，WGS84/WebMercator，无 GCJ-02 偏移）；
// osm（街道底图）；none（无底图，仅看模型）
export type BaseLayerKind = "satellite" | "osm" | "none"

export const DEFAULT_BASE_LAYER: BaseLayerKind = "satellite"

// Esri World Imagery：免 key，国内一般可访问；正式商用请按 Esri 条款申请授权
export const SATELLITE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
// Esri 在部分海域的 19 级瓦片返回灰色 "Map data not yet available" 占位图，
// 限制到 18 级后 Cesium 会用 18 级瓦片放大，灰色块消失。
export const SATELLITE_MAX_LEVEL = 18
export const SATELLITE_CREDIT = "影像 © Esri, Maxar, Earthstar Geographics"
export const OSM_CREDIT = "地图 © OpenStreetMap contributors"

// 管控分级配色（与规划图对应；分级归属待业务方最终确认，在 units.geojson 的 grade 字段）
export const GRADE_META: Record<number, { label: string; color: string }> = {
  1: { label: "一级 · 重点保护", color: "#d4452c" },
  2: { label: "二级 · 保护协调", color: "#c8913f" },
  3: { label: "三级 · 一般协调", color: "#7ba05b" },
}

export const GRADE_COLOR: Record<number, string> = {
  1: GRADE_META[1].color,
  2: GRADE_META[2].color,
  3: GRADE_META[3].color,
}

// 选中态 / 测量工具配色
export const SELECT_COLOR = "#ff5a3c"
// 选中轮廓：金色描边，不改变模型贴图；粗细可在「显示设置」调整
export const SELECT_OUTLINE_COLOR = "#e8b74a"
export const SELECT_OUTLINE_WIDTH_DEFAULT = 3
export const SELECT_OUTLINE_WIDTH_MIN = 1
export const SELECT_OUTLINE_WIDTH_MAX = 10
export const MEASURE_DISTANCE_COLOR = "#ffb04a"
export const MEASURE_AREA_COLOR = "#63c5da"

// 建筑分割审核：每栋建筑候选的审核状态与配色（边界、徽标共用）
export type BuildingStatus = "pending" | "confirmed" | "rejected"

export const BUILDING_STATUS_META: Record<BuildingStatus, { label: string; color: string }> = {
  pending: { label: "待审核", color: "#e0b25a" },
  confirmed: { label: "已确认", color: "#5fbf8a" },
  rejected: { label: "已剔除", color: "#8f959b" },
}

// 人工复核默认连同街巷一起显示。切换到「仅看本栋」才按 CAD 边界裁剪。
export const BUILDING_CLIP_DEFAULT = false
export const SURVEY_OUTLINE_COLOR = "#30f2ce"
