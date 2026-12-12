import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { ChevronDown, Crosshair, Plus, Search, SlidersHorizontal, Sparkles, X } from "lucide-react"
import type { PlatformController } from "@/cesium/PlatformController"
import type { CurrentRoofLayer } from "@/cesium/CurrentRoofLayer"
import { classificationsFor, classificationUnassigned, classificationViewLabels, summarizeClassifications, type ClassificationView } from "@/lib/buildingClassification"
import BuildingClassificationLegend from "./BuildingClassificationLegend"
import type { DoorAction } from "@/cesium/CurrentDoorLabels"
import districtAssignmentData from "@/data/unit-building-assignments.json"
import { appendBuildingEdit, emptyBuildingHistory, loadBuildingHistory, previousBuildingRevision, traverseBuildingHistory, type BuildingEditHistory } from "@/lib/buildingEditHistory"
import { currentBuildingReviewKey as storageKey, loadCurrentBuildingDataset } from "@/lib/currentBuildingReview"
import { adjustMergedBuildingDistricts, groupDistrictAlgorithm, reflowBuildingGroups, unitsWithDistrictEdits } from "@/lib/mergedBuildingDistricts"
import { editBuildings, findBuildingUnit, polygons, removeCourtyard, reviewedBuildings, type BuildingDetailsSelection, type BuildingGroups, type CourtyardRef, type CurrentBuilding, type CurrentDataset, type CurrentFeature, type DrawnOutline, type Edits, type ReviewEdit } from "@/lib/currentBuildings"
import type { MapVisionSuggestion } from "@/lib/buildingVision"
import { hasHistoricArchive } from "@/lib/historicArchives"
import HistoricArchiveList from "./HistoricArchiveList"
import { BuildingSurveyList } from "./BuildingSurveyCard"
import BuildingDoorList from "./BuildingDoorList"
import BuildingCourtyardList, { type CourtyardResult } from "./BuildingCourtyardList"
import CulturalRelicList from "./CulturalRelicList"
import { buildingDoorInfo, doorStatuses, matchesDoorFilter, type DoorFilter } from "@/lib/buildingDoorFilter"
import { applyPreparedDoorMatches, unmatchedDoors } from "@/lib/doorReview"
import { courtyardEvidence, courtyardGroups } from "@/lib/courtyardGroups"
import { hasDuplicateFootprint, overlapBlocksEdit } from "@/lib/buildingVisionEvidence"
import { MANUAL_OUTLINE_LIFT_M, finishCourtyard, finishOutline, rightAnglePoint, sketchPoints, type MapPoint, type OutlineClick, type SketchKnot } from "@/lib/outlineDrawing"
import { doorPair, doorSearchKey, relatedDoorNumbers, surveyEvidenceColors, surveyEvidenceForBuilding, surveyMatchLabel, surveysForBuilding, type SurveyAssociationDecision } from "@/lib/surveys"
import { publishSurveyAssociationReviews, withSurveyAssociationDecision } from "@/lib/surveyAssociationReview"
import { pointInRing, type UnitFeature } from "@/lib/units"
import BuildingVisionReview from "./BuildingVisionReview"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover"

interface Draft {
  replace: boolean
  paths: SketchKnot[][]
  arc: boolean
  via: MapPoint | null
  courtyard?: { building: CurrentBuilding; anchor: MapPoint; ref?: CourtyardRef }
}
interface DoorLinkDraft {
  anchor: string
  number: string
  mode: "attach" | "detach"
  targets: string[]
}
interface BuildingSave {
  edits: Edits
  ids?: string[]
  created?: CurrentFeature[]
  message?: string
  mergedId?: string
  groupChange?: { groups: BuildingGroups; target?: string }
}
const defaultDoorFilter: DoorFilter = { query: "", status: "with-door" }
const btn = "border border-ink-600 rounded-md px-2.5 py-1.5 text-xs text-sand hover:text-paper disabled:opacity-35 disabled:cursor-not-allowed"
const field = "w-full rounded-md border border-ink-600 bg-ink-850 px-2.5 py-2 text-xs text-paper"
const menu = "border-ink-600 bg-ink-900 text-paper"
const menuItem = "text-xs focus:bg-ink-700 focus:text-paper"
const labels = { pending: "待核", confirmed: "已确认", merged: "已合并", excluded: "已排除" }
const tones = { pending: "#5ee3ff", merged: "#c1a5ff", confirmed: "#6bd59a", excluded: "#8f959b" }
const historicArchiveColor = "#f4c16e"
const districtAssignments: Record<string, number | null | undefined> = districtAssignmentData

function newBuilding(outline: DrawnOutline, code: string, units: UnitFeature[]): CurrentFeature {
  return { type:"Feature", geometry:outline.geometry, properties:{
    id: "M-" + crypto.randomUUID(), cad_code:code, manually_drawn:true, outline_paths:outline.outline_paths,
    area_m2:outline.area_m2, display_height_m:outline.display_height_m, unit:findBuildingUnit(outline.geometry,units), wall_edits:0,
    cad_handles:[], door_number:null, cad_door:null, door_candidates:[], survey_candidates:[],
  } }
}

function download(contents: string, filename: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: "application/geo+json" }))
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function CurrentBuildingPanel({ controller, flaggedBuildings, units, unitFilter, onUnitFilterChange, initialRoof, onSurveyBuilding }: {
  controller: PlatformController | null
  flaggedBuildings: ReadonlySet<string>
  units: UnitFeature[]
  unitFilter: string
  onUnitFilterChange: (value: string) => void
  initialRoof: string | null
  onSurveyBuilding: (selection: BuildingDetailsSelection | null) => void
}) {
  const [data, setData] = useState<CurrentDataset | null>(null)
  const [mapStyle, setMapStyle] = useState<"review" | ClassificationView>(() => {
    const theme = new URLSearchParams(location.search).get("theme")
    return theme === "type" || theme === "action" ? theme : "review"
  })
  const [classificationFilter, setClassificationFilter] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState(emptyBuildingHistory)
  const [chosen, setChosen] = useState<string[]>([])
  const [showBuildingEdit, setShowBuildingEdit] = useState(false)
  const [groupDoorDraft, setGroupDoorDraft] = useState<string | null>(null)
  const [activeDoor, setActiveDoor] = useState<{ id: string; number: string } | null>(null)
  const [doorLink, setDoorLink] = useState<DoorLinkDraft | null>(null)
  const [courtyard, setCourtyard] = useState<CourtyardRef | null>(null)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<"all" | "grouped" | ReviewEdit["status"]>("all")
  const [onlySurveyed, setOnlySurveyed] = useState(() => new URLSearchParams(location.search).get("surveyed") === "1")
  const [onlyFlagged, setOnlyFlagged] = useState(false)
  const [singlePreview, setSinglePreview] = useState(false)
  const [documentList, setDocumentList] = useState<"archives" | "surveys" | "relics" | "doors" | "courtyards" | null>(
    () => {
      const entry = new URLSearchParams(location.search)
      if (entry.get("doors") === "unmatched") return "doors"
      return entry.get("courtyard") === "1" ? "courtyards" : null
    },
  )
  const [doorFilter, setDoorFilter] = useState<DoorFilter>(() =>
    new URLSearchParams(location.search).get("doors") === "unmatched"
      ? { query:"", status:"unmatched" } : defaultDoorFilter)
  const [courtyardQuery, setCourtyardQuery] = useState(() => new URLSearchParams(location.search).get("door") ?? "")
  const [showRelics, setShowRelics] = useState(true)
  const [showRelicBoundaries, setShowRelicBoundaries] = useState(false)
  const [documentFocus, setDocumentFocus] = useState<string[] | null>(null)
  const [showOriginal, setShowOriginal] = useState(() => new URLSearchParams(location.search).get("compare") === "1")
  const [changedOnly, setChangedOnly] = useState(false)
  const [listLimit, setListLimit] = useState(100)
  const [visionOpen, setVisionOpen] = useState(false)
  const [error, setError] = useState("")
  const [door, setDoor] = useState("")
  const [revision, setRevision] = useState(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [notice, setNotice] = useState("")
  const surveyReviews = snapshot.surveyReviews
  const layer = useRef<CurrentRoofLayer | null>(null)
  const entryLocated = useRef(false)
  const districtsReady = units.length > 0
  const reviewed = useMemo(() => data ? reviewedBuildings(data,snapshot.edits,snapshot.created) : [], [data,snapshot.edits,snapshot.created])
  const restoredLayout = useMemo(() => {
    const baseUnits = controller?.getDistrictBaseUnits()
    if (!baseUnits?.length || !districtsReady || !snapshot.groups || !Object.values(snapshot.groups).some(group => !group.doorOnly) ||
      snapshot.districtAlgorithm === groupDistrictAlgorithm) return null
    const previous = previousBuildingRevision(snapshot)
    const newestWasMerge = previous && Object.entries(snapshot.groups).some(([id, group]) =>
      group.legacyReview?.status === "merged" && !previous.groups?.[id])
    const base = snapshot.districtBase ?? (newestWasMerge ? previous.districts : snapshot.districts) ?? {}
    return { base, ...reflowBuildingGroups(snapshot.groups,reviewed,baseUnits,base) }
  }, [controller, districtsReady, reviewed, snapshot])
  useEffect(() => {
    if (!restoredLayout || !data) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      try {
        if (JSON.stringify(loadBuildingHistory(data)) !== JSON.stringify(snapshot)) return
        const migrated: BuildingEditHistory = { ...snapshot, groups:restoredLayout.groups,
          districts:restoredLayout.districts, districtBase:restoredLayout.base, districtAlgorithm:groupDistrictAlgorithm }
        localStorage.setItem(storageKey(data),JSON.stringify(migrated))
        controller?.setMergedBuildingDistricts(migrated.districts)
        setSnapshot(migrated)
        const unresolved = [...restoredLayout.results.values()].some(result =>
          result.kind === "conflict" || result.kind === "outside" || result.kind === "geometry")
        setNotice(unresolved ? "已重算打组边界，部分位置待复核" : "已重算打组边界")
      } catch (err) { setError(String(err)) }
    })
    return () => { cancelled = true }
  }, [controller, data, restoredLayout, snapshot])
  const groups = restoredLayout?.groups ?? snapshot.groups
  const groupByMember = useMemo(() => {
    const mappings = new Map<string, string>()
    for (const [id, group] of Object.entries(groups ?? {})) {
      for (const member of group.members) mappings.set(member,id)
    }
    return mappings
  }, [groups])
  const items = useMemo(() => {
    return reviewed.map(b => {
      const p = b.properties
      const assigned = districtAssignments[p.id]
      const unit = !units.length ? p.unit :
        p.manually_drawn || p.members.length > 1 ? findBuildingUnit(b.geometry,units) : assigned === undefined ? p.unit : assigned
      const groupId = groupByMember.get(p.id)
      const group = groupId ? groups?.[groupId] : undefined
      const groupDoor = group?.door !== undefined ? group.door : group?.legacyReview?.door
      return unit === p.unit && !groupId ? b : { ...b, properties:{ ...p, unit,
        group_id:groupId, group_unit:group?.unit, group_door:groupDoor ?? undefined } }
    })
  }, [reviewed, units, groups, groupByMember])
  const scoped = useMemo(() => unitFilter === "all" ? items :
    items.filter(({ properties:p }) => String(p.group_unit ?? p.unit) === unitFilter), [items, unitFilter])
  const shown = useMemo(() => changedOnly ? scoped.filter(b => b.properties.wall_edits > 0 || b.properties.manually_drawn) : scoped, [scoped, changedOnly])
  const surveyMap = useMemo(() => {
    const highlights = new Map<string, string>()
    const buildings = scoped.filter(({ properties }) => {
      if (properties.status === "excluded") return false
      const match = surveyEvidenceForBuilding(properties.cad_handles, surveyReviews)
      if (!match) return false
      highlights.set(properties.id, surveyEvidenceColors[match])
      return true
    })
    return { buildings, highlights }
  }, [scoped, surveyReviews])
  const allDoorEntries = useMemo(() => items.filter(({ properties }) => properties.status !== "excluded").map(buildingDoorInfo), [items])
  const doorEntries = useMemo(() => unitFilter === "all" ? allDoorEntries :
    allDoorEntries.filter(({ building: { properties:p } }) => String(p.group_unit ?? p.unit) === unitFilter), [allDoorEntries, unitFilter])
  const doorMap = useMemo(() => {
    const query = doorSearchKey(doorFilter.query)
    if (doorFilter.status === "unmatched") {
      const scopedEntries = new Set(doorEntries)
      const unmatched = unmatchedDoors(allDoorEntries).filter(row => row.number.includes(query))
        .map(row => ({ ...row, candidates:row.candidates.filter(entry => scopedEntries.has(entry)) }))
        .filter(row => unitFilter === "all" || row.candidates.length)
      const withoutCandidates = unmatched.filter(row => !row.candidates.length)
      const rows = doorFilter.withoutCandidates ? withoutCandidates : unmatched
      const buildings = [...new Set(rows.flatMap(row => row.candidates.map(({ building }) => building)))]
      return { unmatched:{ rows, total:unmatched.length, withoutCandidates:withoutCandidates.length }, matches:[], buildings,
        highlights:new Map(buildings.map(({ properties }) => [properties.id, doorStatuses.review.color])) }
    }
    const matches = doorEntries.filter(info => matchesDoorFilter(info, doorFilter))
    if (query) matches.sort((a,b) => Number(b.keys.includes(query)) - Number(a.keys.includes(query)))
    return {
      matches,
      buildings: matches.map(info => info.building),
      highlights: new Map(matches.map(info => [info.building.properties.id, doorStatuses[info.status].color])),
    }
  }, [allDoorEntries, doorEntries, doorFilter, unitFilter])
  const showingSurveyMap = documentList === "surveys" && !draft
  const showingDoorMap = documentList === "doors" && !draft
  const showingCourtyardMap = documentList === "courtyards" && !draft
  const courtyardMap = useMemo(() => {
    if (!showingCourtyardMap) return undefined
    const byHandle = new Map(scoped.flatMap(building => building.properties.status === "excluded" ? [] :
      building.properties.cad_handles.map(handle => [handle, building] as const)))
    const query = doorSearchKey(courtyardQuery)
    const results: CourtyardResult[] = []
    for (const [id, group] of Object.entries(courtyardGroups)) {
      if (!group || !id.includes(query)) continue
      const buildings = [...new Set(group.members.map(handle => byHandle.get(handle)))]
        .filter((building): building is CurrentBuilding => !!building)
      if (buildings.length >= 2) results.push({ id, evidence:group.evidence, courtArea:group.courtArea, buildings })
    }
    results.sort((a,b) => Number(b.id === query) - Number(a.id === query) || a.id.localeCompare(b.id,"zh",{ numeric:true }))
    const buildings = [...new Set(results.flatMap(result => result.buildings))]
    const highlights = new Map(results.flatMap(result => result.buildings.map(({ properties }) =>
      [properties.id, courtyardEvidence[result.evidence].color] as const)))
    return { results, buildings, highlights }
  }, [showingCourtyardMap, courtyardQuery, scoped])
  const showingDocumentedMap = !documentList && !draft && onlySurveyed
  const visible = useMemo(() => {
    const query = doorSearchKey(search)
    const matches = shown.filter(({ properties: p }) => {
      const surveys = p.cad_handles.flatMap(handle => surveysForBuilding(handle, surveyReviews))
      return (statusFilter === "all" ? p.status !== "excluded" :
        statusFilter === "grouped" ? !!p.group_id && p.status !== "excluded" : p.status === statusFilter) &&
        (!onlySurveyed || surveys.length > 0 || hasHistoricArchive(p.cad_handles)) &&
        (!onlyFlagged || p.cad_handles.some(id => flaggedBuildings.has(id))) &&
        [p.id, p.cad_code, p.heritage?.name ?? "", p.heritage?.part ?? "", p.group_door ?? "", p.door_number ?? "", ...p.door_candidates,
          ...p.cad_handles.flatMap(relatedDoorNumbers), ...surveys, ...p.cad_handles]
          .some(value => doorSearchKey(value).includes(query))
    })
    if (query) matches.sort((a,b) => Number(doorSearchKey(b.properties.cad_door ?? "") === query) - Number(doorSearchKey(a.properties.cad_door ?? "") === query))
    return matches
  }, [shown, search, statusFilter, onlySurveyed, onlyFlagged, flaggedBuildings, surveyReviews])
  const documentedMap = useMemo(() => {
    if (!showingDocumentedMap) return undefined
    const buildings = visible.filter(({ properties }) => properties.status !== "excluded")
    const highlights = new Map(buildings.map(({ properties: p }) => [
      p.id, hasHistoricArchive(p.cad_handles) ? historicArchiveColor : surveyMap.highlights.get(p.id) ?? surveyEvidenceColors.review,
    ]))
    return { buildings, highlights }
  }, [showingDocumentedMap, visible, surveyMap])
  const surveyMapWithSelection = useMemo(() => {
    if (!showingSurveyMap || !chosen.length) return surveyMap
    const selected = new Set(chosen)
    const extras = scoped.filter(({ properties: p }) => selected.has(p.id) &&
      p.status !== "excluded" && !surveyMap.highlights.has(p.id))
    if (!extras.length) return surveyMap
    const highlights = new Map(surveyMap.highlights)
    for (const { properties } of extras) highlights.set(properties.id, surveyEvidenceColors.review)
    return { buildings: [...surveyMap.buildings, ...extras], highlights }
  }, [showingSurveyMap, chosen, scoped, surveyMap])
  const referenceMap = showingSurveyMap ? surveyMapWithSelection : showingDoorMap ? doorMap : courtyardMap
  const overview = referenceMap ?? documentedMap
  const activeClassification = !documentList && !draft && !doorLink && mapStyle !== "review" ? mapStyle : null
  const classificationSummary = useMemo(() => activeClassification
    ? summarizeClassifications(visible, activeClassification)
    : null, [activeClassification, visible])
  const filteredBuildings = useMemo(() => classificationSummary && classificationFilter
    ? visible.filter(({ properties }) => classificationSummary.labelsByBuilding.get(properties.id) === classificationFilter)
    : visible, [classificationSummary, classificationFilter, visible])
  const mapBuildings = doorLink ? scoped : activeClassification ? filteredBuildings : overview?.buildings ?? shown
  const focusResults = activeClassification && classificationFilter ? filteredBuildings : documentedMap?.buildings
  const mapHighlights = classificationSummary?.highlights ?? overview?.highlights
  const doorAnchor = activeDoor ? items.find(b => b.properties.id === activeDoor.id && b.properties.status !== "excluded") : undefined
  const anchorGroup = doorAnchor?.properties.group_id ? groups?.[doorAnchor.properties.group_id] : undefined
  const anchorMembers = useMemo(() => anchorGroup?.members ?? (doorAnchor ? [doorAnchor.properties.id] : []), [anchorGroup, doorAnchor])
  const canDetach = anchorMembers.length > 1 && items.some(({ properties:p }) =>
    p.id !== activeDoor?.id && p.status !== "excluded" && anchorMembers.includes(p.id))
  const selected = useMemo(() => chosen.map(id => mapBuildings.find(b => b.properties.id === id)).filter(b => !!b), [chosen, mapBuildings])
  const [first] = selected
  const selectedGroupId = first?.properties.group_id
  const selectedGroup = selectedGroupId && selected.every(building => building.properties.group_id === selectedGroupId) ? groups?.[selectedGroupId] : undefined
  const activeGroupMembers = selectedGroup?.members.filter(id => items.some(b => b.properties.id === id && b.properties.status !== "excluded")) ?? []
  useEffect(() => {
    if (!controller || !singlePreview || selected.length !== 1 || draft) return
    controller.setCurrentBuildingClip(polygons(first.geometry).map(([outer]) => outer.slice(0,-1)))
    return () => controller.setCurrentBuildingClip([])
  }, [controller, singlePreview, first, selected.length, draft])
  const courtyardBuilding = courtyard && mapBuildings.find(item => item.properties.id === courtyard.buildingId && item.properties.status !== "excluded")
  const chooseBuildings = useCallback((ids: string[]) => {
    setShowBuildingEdit(false)
    setGroupDoorDraft(null)
    setActiveDoor(null)
    setDoorLink(null)
    setCourtyard(null)
    setChosen(ids)
  }, [])
  function changeClassificationFilter(category: string | null) {
    setClassificationFilter(category)
    setListLimit(100)
    setSinglePreview(false)
    chooseBuildings([])
  }
  function changeMapStyle(next: typeof mapStyle) {
    if (next === mapStyle) return
    setMapStyle(next)
    setClassificationFilter(null)
    setListLimit(100)
  }
  const previousUnitFilter = useRef(unitFilter)
  useEffect(() => {
    if (previousUnitFilter.current === unitFilter) return
    previousUnitFilter.current = unitFilter
    setListLimit(100)
    setSinglePreview(false)
    chooseBuildings([])
  }, [unitFilter, chooseBuildings])
  useEffect(() => {
    const building = (selected.length === 1 || selectedGroup) ? selected[0] : null
    const handles = building?.properties.cad_handles ?? []
    const group = selectedGroup && building?.properties.group_door ?
      items.filter(({ properties:p }) => p.group_id === selectedGroupId && p.status !== "excluded") : undefined
    onSurveyBuilding(building && (group || (selected.length === 1 && (buildingDoorInfo(building).status !== "missing" ||
      (classificationsFor(handles).length > 0) || handles.some(handle => surveysForBuilding(handle, surveyReviews).length) || hasHistoricArchive(handles)))) ? { building, group } : null)
    return () => onSurveyBuilding(null)
  }, [selected, selectedGroup, selectedGroupId, items, onSurveyBuilding, surveyReviews])
  const currentDoor = selected.length === 1 ? first.properties.door_number ?? "" : ""

  useEffect(() => { setDoor(currentDoor) }, [currentDoor, first?.properties.id, selected.length])
  useEffect(() => {
    const abort = new AbortController()
    async function load() {
      const dataset = await loadCurrentBuildingDataset()
      if (abort.signal.aborted) return
      let saved = loadBuildingHistory(dataset)
      let batchError = ""
      try {
        const paired = applyPreparedDoorMatches(dataset, saved)
        if (paired !== saved) {
          localStorage.setItem(storageKey(dataset),JSON.stringify(paired))
          if (paired.past.length > saved.past.length) setNotice(`${paired.past.at(-1)?.action} · 已保存到本机`)
          saved = paired
        }
      } catch (err) {
        batchError = `批量门牌配对未保存 · ${String(err)}`
      }
      controller?.setMergedBuildingDistricts(saved.districts)
      publishSurveyAssociationReviews(saved.surveyReviews)
      setSnapshot(saved)
      setData(dataset)
      setError(batchError)
    }
    load().catch(e => { if (!abort.signal.aborted) setError(String(e)) })
    return () => abort.abort()
  }, [controller, revision])

  useEffect(() => {
    if (!data) return
    const refresh = (e: StorageEvent) => {
      if (e.key !== storageKey(data) && e.key !== null) return
      try {
        const saved = loadBuildingHistory(data)
        controller?.setMergedBuildingDistricts(saved.districts)
        publishSurveyAssociationReviews(saved.surveyReviews)
        setSnapshot(saved); chooseBuildings([]); setDraft(null); setNotice("已载入其他窗口的修改")
      }
      catch (err) { setError(String(err)) }
    }
    window.addEventListener("storage", refresh)
    return () => window.removeEventListener("storage", refresh)
  }, [controller, data, chooseBuildings])

  const toggle = useCallback((id: string) => {
    setShowBuildingEdit(false)
    setGroupDoorDraft(null)
    setActiveDoor(null)
    setCourtyard(null)
    setChosen(old => old.includes(id) ? old.filter(v => v !== id) : [...old, id])
  }, [])
  const pickCourtyard = useCallback((ref: CourtyardRef | null) => {
    setCourtyard(old => old && ref && old.buildingId === ref.buildingId &&
      old.polygonIndex === ref.polygonIndex && old.ringIndex === ref.ringIndex ? null : ref)
    if (ref) {
      setShowBuildingEdit(false)
      setGroupDoorDraft(null)
      setActiveDoor(null)
      setChosen([])
    }
  }, [])
  const pickDoor = useEffectEvent((id: string, number: string) => {
    if (doorLink) { pickLinkTarget(id); return }
    setSinglePreview(false)
    const p = mapBuildings.find(b => b.properties.id === id)?.properties
    if (p?.group_id && p.group_door) {
      chooseBuildings(mapBuildings.filter(b => b.properties.group_id === p.group_id && b.properties.status !== "excluded").map(b => b.properties.id))
    } else {
      chooseBuildings([id])
    }
    setActiveDoor({ id, number })
  })
  const pickRoof = useEffectEvent((id: string) => {
    if (doorLink) pickLinkTarget(id)
    else toggle(id)
  })
  const pickRoofCourtyard = useEffectEvent((ref: CourtyardRef | null) => {
    if (!doorLink) pickCourtyard(ref)
    else if (ref) pickLinkTarget(ref.buildingId)
  })
  const doorAction = useEffectEvent((action: DoorAction) => {
    if (action === "cancel") { setDoorLink(null); return }
    if (action === "save") { saveDoorLink(); return }
    if (!doorAnchor || !activeDoor || (action === "detach" && !canDetach)) return
    setGroupDoorDraft(null)
    setShowBuildingEdit(false)
    setDoorLink({ anchor:doorAnchor.properties.id, number:activeDoor.number, mode:action, targets:[] })
  })
  useEffect(() => {
    if (!controller) return
    const current = controller.openCurrentRoofs(id => pickRoof(id),ref => pickRoofCourtyard(ref),
      (id, number) => pickDoor(id, number), action => doorAction(action))
    layer.current = current
    return () => { controller.closeCurrentRoofs(current); layer.current = null }
  }, [controller])
  useEffect(() => {
    layer.current?.draw(mapBuildings, items, showOriginal && !referenceMap && !activeClassification, mapHighlights,
      activeClassification ? classificationUnassigned.color : undefined)
  }, [mapBuildings, items, showOriginal, referenceMap, mapHighlights, activeClassification, controller])
  useEffect(() => {
    if (documentFocus) controller?.focusCurrentRoofs(documentFocus)
  }, [documentFocus, controller])
  useEffect(() => {
    controller?.showCulturalRelics(showRelics, showRelicBoundaries)
  }, [controller, showRelics, showRelicBoundaries])
  useEffect(() => () => controller?.showCulturalRelics(false, false), [controller])
  useEffect(() => {
    const preview = doorLink?.mode === "attach" ? [...new Set([...anchorMembers,...doorLink.targets])] :
      doorLink?.mode === "detach" ? anchorMembers.filter(id => !doorLink.targets.includes(id)) : chosen
    layer.current?.select(preview,courtyard)
  }, [anchorMembers, doorLink, chosen, courtyard, items, controller])
  useEffect(() => {
    if (!doorAnchor || draft) {
      layer.current?.setDoorActions()
      return
    }
    const conflict = doorLink?.mode === "attach" ? [...new Set(items
      .filter(b => doorLink.targets.includes(b.properties.id))
      .map(b => buildingDoorInfo(b).primary)
      .filter(value => value && doorSearchKey(value) !== doorSearchKey(doorLink.number)))].join("、") : undefined
    layer.current?.setDoorActions({ id:doorAnchor.properties.id, canDetach,
      mode:doorLink?.mode, number:doorLink?.number, count:doorLink?.targets.length, conflict })
  }, [canDetach, doorAnchor, doorLink, draft, items, controller])
  const startCourtyard = useCallback((firstPoint?: MapPoint) => {
    if (!draft) return
    if (draft.arc) { setError("请先完成当前圆弧，再画天井。"); return }
    try {
      const outline = finishOutline(draft.paths,0)
      const [outer, ...holes] = polygons(outline.geometry)[0]
      if (firstPoint) {
        const [x,y] = firstPoint
        if (!pointInRing(x,y,outer) || holes.some(ring => pointInRing(x,y,ring))) {
          setError("天井的第一点须位于建筑外圈内。")
          return
        }
      }
      setDraft({ ...draft, paths: [...draft.paths,firstPoint ? [{ point:firstPoint }] : []] })
      setError("")
    } catch (err) { setError(String(err)) }
  }, [draft])
  useEffect(() => {
    const addPoint = (point: MapPoint | null, mode: OutlineClick) => {
      if (!draft) return
      if (!point) {
        setError(draft.courtyard || draft.paths[0].length ? "此处无法落到绘制平面，请切回俯视后继续。" : "请在已加载的建筑表面点击第一点。")
        return
      }
      if (mode === "courtyard" && !draft.courtyard && draft.paths.length === 1) {
        startCourtyard(point)
        return
      }
      setError("")
      if (draft.arc && !draft.via) { setDraft({ ...draft, via: point }); return }
      const path = draft.paths[draft.paths.length-1]
      try {
        if (draft.courtyard && !path.length) {
          const { building, ref } = draft.courtyard
          const [x,y] = point
          const inside = polygons(building.geometry).some(([outer,...holes],index) =>
            (!ref || ref.polygonIndex === index) && pointInRing(x,y,outer) &&
            !holes.some((hole,i) => ref?.ringIndex !== i+1 && pointInRing(x,y,hole)))
          if (!inside) throw new Error("请在这栋建筑的外圈以内、其他天井以外点击第一点。")
        }
        if (mode === "right-angle" && path.length >= 2) {
          const corner = path[path.length-1]
          if (corner.via || draft.arc) throw new Error("直角吸附用于相邻的两条直边，圆弧请直接点击绘制。")
          point = rightAnglePoint(path[path.length-2].point,corner.point,point)
        }
        const next = [...path, draft.via ? { point, via: draft.via } : { point }]
        sketchPoints(next)
        setDraft({ ...draft, paths: [...draft.paths.slice(0,-1),next], arc: false, via: null })
      } catch (err) { setError(String(err)) }
    }
    layer.current?.previewDraft(draft?.paths ?? null, draft?.via ?? null, addPoint, draft?.courtyard?.anchor)
  }, [draft, controller, startCourtyard])
  useEffect(() => {
    if (!controller || !initialRoof || entryLocated.current || !items.length) return
    const abort = new AbortController()
    async function locate() {
      let handles = [initialRoof!]
      if (initialRoof!.startsWith("X-")) {
        const response = await fetch(import.meta.env.BASE_URL + "data/current-buildings.geojson", { signal: abort.signal })
        if (!response.ok) return
        const legacy: CurrentDataset = await response.json()
        handles = legacy.features.find(f => f.properties.id === initialRoof)?.properties.cad_handles ?? []
      }
      if (abort.signal.aborted) return
      const target = items.find(b => b.properties.status !== "excluded" && b.properties.members.some(h => handles.includes(h)))
      if (target) {
        controller?.focusCurrentRoof(target.properties.id)
        chooseBuildings([target.properties.id])
      }
      entryLocated.current = true
    }
    locate().catch(e => { if (!abort.signal.aborted) setError(String(e)) })
    return () => abort.abort()
  }, [controller, initialRoof, items, chooseBuildings])

  const assertCurrentHistory = useCallback(() => {
    if (!data) throw new Error("建筑图层尚未加载。")
    const latest = loadBuildingHistory(data)
    if (JSON.stringify(latest) !== JSON.stringify(snapshot)) {
      controller?.setMergedBuildingDistricts(latest.districts)
      publishSurveyAssociationReviews(latest.surveyReviews)
      setSnapshot(latest); chooseBuildings([]); setDraft(null); setNotice("")
      throw new Error("其他窗口已修改记录，已刷新，请重新选择。")
    }
    return data
  }, [controller, data, snapshot, chooseBuildings])

  const persistHistory = useCallback((dataset: CurrentDataset, next: BuildingEditHistory, message: string, ids?: string[]) => {
    assertCurrentHistory()
    try {
      localStorage.setItem(storageKey(dataset),JSON.stringify(next))
    } catch (err) {
      if (err instanceof DOMException && err.name === "QuotaExceededError") {
        throw new Error("浏览器存储空间不足，本次修改未保存。")
      }
      throw err
    }
    if (next.districts !== snapshot.districts) controller?.setMergedBuildingDistricts(next.districts)
    publishSurveyAssociationReviews(next.surveyReviews)
    setSnapshot(next)
    if (ids) chooseBuildings(ids)
    setError("")
    setNotice(message)
  }, [assertCurrentHistory, controller, snapshot.districts, chooseBuildings])

  const save = useCallback(({ edits, ids, created = snapshot.created, message = "已保存到本机", mergedId, groupChange }: BuildingSave) => {
    try {
      if (!edits) throw new Error("工作台已更新，请刷新页面后重新操作。")
      const data = assertCurrentHistory()
      const buildings = reviewedBuildings(data, edits, created)
      let nextGroups = groupChange?.groups ?? snapshot.groups
      let districts = snapshot.districts
      let districtBase = snapshot.districtBase ?? restoredLayout?.base ?? districts
      const baseUnits = controller?.getDistrictBaseUnits() ?? []
      if (mergedId) {
        if (!baseUnits.length) throw new Error("分区边界加载中，请稍后保存。")
        const building = buildings.find(item => item.properties.id === mergedId)!
        const adjustment = adjustMergedBuildingDistricts([building],buildings,unitsWithDistrictEdits(baseUnits,districtBase ?? {}))
        if (adjustment.kind === "adjusted") {
          districtBase = { ...districtBase, ...adjustment.edits }
          message = `已保存，分区边界已调整，建筑归入 ${String(adjustment.owner).padStart(2, "0")} 单元`
        } else if (adjustment.kind === "conflict") {
          message = "建筑已保存，边界调整涉及其他建筑或分区，请复核"
        } else if (adjustment.kind === "outside") {
          message = "建筑已保存，部分轮廓超出现有分区覆盖范围，边界待复核"
        }
      }
      if (nextGroups || mergedId) {
        if (!baseUnits.length) throw new Error("分区边界加载中，请稍后保存。")
        districtBase ??= {}
        const layout = reflowBuildingGroups(nextGroups ?? {},buildings,baseUnits,districtBase)
        nextGroups = layout.groups
        districts = layout.districts
        const result = groupChange?.target ? layout.results.get(groupChange.target) : undefined
        if (result) {
          const unit = result.owner === null ? "" : ` · ${String(result.owner).padStart(2,"0")} 分区`
          if (result.kind === "adjusted") message = "已打组，附近分区线已更新" + unit
          if (result.kind === "unchanged") message = "已打组，体块已在同一分区" + unit
          if (result.kind === "conflict") message = "已打组，分区线与其他体块冲突处待复核" + unit
          if (result.kind === "outside") message = "已打组，部分体块超出分区覆盖范围，边界待复核" + unit
          if (result.kind === "geometry") message = "已打组，分区线计算遇到不规则轮廓，边界待复核"
        }
      }
      const action = message === "已保存到本机" ? "修改建筑" : message.replace(/，?已保存到本机$/,"")
      const next = appendBuildingEdit(snapshot,{
        edits, created, districts, districtBase, districtAlgorithm:groupDistrictAlgorithm,
        groups:nextGroups, surveyReviews:snapshot.surveyReviews,
      },action)
      if (next) persistHistory(data,next,message,ids)
      return true
    } catch (err) { setError(String(err)); return false }
  }, [assertCurrentHistory, controller, persistHistory, snapshot, restoredLayout])

  function edit(status: ReviewEdit["status"]) {
    if (!first || selected.length !== 1) return
    const edits = editBuildings(snapshot.edits,selected,status,door.trim() || null)
    save({ edits, ids:[first.properties.id] })
  }

  function groupSelected(groupDoor: string | null) {
    const nextGroups = { ...groups }
    const members = new Set<string>()
    for (const { properties:p } of selected) {
      if (p.group_id) {
        for (const id of groups?.[p.group_id]?.members ?? []) members.add(id)
        delete nextGroups[p.group_id]
      } else {
        members.add(p.id)
      }
    }
    if (members.size < 2) return
    const id = "G-" + crypto.randomUUID()
    nextGroups[id] = { members:[...members], door:groupDoor }
    save({ edits:snapshot.edits, ids:[...members], message:"已打组", groupChange:{ groups:nextGroups,target:id } })
  }

  function saveGroupDoor(value: string) {
    const groupDoor = value.trim() || null
    if (!selectedGroup || !selectedGroupId) {
      if (selected.length > 1) groupSelected(groupDoor)
      return
    }
    const nextGroups = { ...groups, [selectedGroupId]:{ ...selectedGroup, door:groupDoor } }
    save({ edits:snapshot.edits, ids:chosen, message:"已保存组门牌", groupChange:{ groups:nextGroups } })
  }

  function pickLinkTarget(id: string) {
    if (!doorLink || id === doorLink.anchor || !items.some(b => b.properties.id === id && b.properties.status !== "excluded")) return
    if (anchorMembers.includes(id) !== (doorLink.mode === "detach")) return
    setDoorLink(current => current && ({ ...current, targets:current.targets.includes(id)
      ? current.targets.filter(target => target !== id) : [...current.targets,id] }))
  }

  function saveDoorLink() {
    if (!doorLink?.targets.length || !doorAnchor) return
    const { anchor, number, mode, targets } = doorLink
    const editingGroupId = doorAnchor.properties.group_id
    const id = editingGroupId ?? ("G-" + crypto.randomUUID())
    const targetIds = new Set(targets)
    const nextGroups = { ...groups }
    const members = mode === "attach" ? [...new Set([...anchorMembers,...targets])] : anchorMembers.filter(h => !targetIds.has(h))
    if (mode === "attach") {
      for (const [otherId, other] of Object.entries(nextGroups)) {
        if (otherId === id || !other.members.some(h => targetIds.has(h))) continue
        const remaining = other.members.filter(h => !targetIds.has(h))
        if (remaining.length) nextGroups[otherId] = { ...other, members:remaining }
        else delete nextGroups[otherId]
      }
    }
    nextGroups[id] = { ...anchorGroup, members, door:number }
    const message = mode === "attach" ? `已关联 ${targets.length} 个体块至 ${number}` : `已从 ${number} 移出 ${targets.length} 个体块`
    if (save({ edits:snapshot.edits, ids:members, message, groupChange:{ groups:nextGroups } })) setActiveDoor({ id:anchor, number })
  }

  function ungroupSelected() {
    if (!selectedGroupId) return
    const nextGroups = { ...groups }
    delete nextGroups[selectedGroupId]
    save({ edits:snapshot.edits, ids:chosen, message:"已解组并重新计算分区", groupChange:{ groups:nextGroups } })
  }

  function selectWholeGroup() {
    setChangedOnly(false)
    chooseBuildings(activeGroupMembers.filter(id => scoped.some(building => building.properties.id === id)))
  }

  const deleteSelected = useCallback(() => {
    if (!selected.length) return
    const edits = selected.reduce((changes,b) => editBuildings(changes,[b],"excluded",b.properties.door_number),snapshot.edits)
    save({ edits, ids:[], message:`已删除 ${selected.length} 个轮廓，已保存到本机` })
  }, [save, selected, snapshot])

  const deleteCourtyard = useCallback(() => {
    if (!courtyard || !courtyardBuilding) return
    const p = courtyardBuilding.properties
    try {
      const outline = removeCourtyard(courtyardBuilding,courtyard)
      if (!outline) throw new Error("所选天井已变化，请重新点选。")
      const edits = editBuildings(snapshot.edits,[courtyardBuilding],p.status,p.door_number,outline)
      save({ edits, ids:[p.id], message:"已删除选中的天井，已保存到本机" })
    } catch (err) { setError(String(err)) }
  }, [courtyard, courtyardBuilding, snapshot, save])

  const moveHistory = useCallback((undo: boolean) => {
    try {
      const data = assertCurrentHistory()
      const next = traverseBuildingHistory(snapshot,undo)
      if (!next) return
      reviewedBuildings(data,next.history.edits,next.history.created)
      persistHistory(data,next.history,`${undo ? "已撤销" : "已重做"} · ${next.action}`,[])
    } catch (err) { setError(String(err)) }
  }, [assertCurrentHistory, persistHistory, snapshot])
  const undoSaved = useCallback(() => moveHistory(true), [moveHistory])
  const redoSaved = useCallback(() => moveHistory(false), [moveHistory])

  function reviewSurveyAssociation(handle: string, id: string, decision: SurveyAssociationDecision | null) {
    const data = assertCurrentHistory()
    const surveyReviews = withSurveyAssociationDecision(snapshot.surveyReviews,handle,id,decision)
    const action = `${decision === "confirmed" ? "确认" : decision === "rejected" ? "否定" : "恢复"}普查关联 ${id}`
    const next = appendBuildingEdit(snapshot,{ ...snapshot, surveyReviews },action)
    if (next) persistHistory(data,next,`已保存 · ${action}`)
    return surveyReviews
  }

  function confirmVision(item: MapVisionSuggestion) {
    if (!data || draft) return false
    const { action } = item.suggestion
    const created = snapshot.created ?? []
    if (item.outline && overlapBlocksEdit(item.outline.geometry,items,action === "redraw" ? item.target?.properties.id : undefined)) {
      setError("当前轮廓与该建议重叠，请重新识别。")
      return false
    }
    if (action === "add" && item.outline) {
      const building = newBuilding(item.outline, "补绘-"+String(created.length+1).padStart(4,"0"), units)
      const id = building.properties.id
      const edits: Edits = { ...snapshot.edits, [id]: { members:[id], status:"confirmed", door:null } }
      return save({ edits, ids:[id], created:[...created,building], message:"已确认补绘轮廓" })
    }
    if (!item.target || (action !== "remove" && action !== "redraw")) return false
    const target = items.find(building => building.properties.id === item.target?.properties.id)
    if (!target || target.properties.status === "excluded" || JSON.stringify(target) !== JSON.stringify(item.target)) {
      setError("对应的现状轮廓已变化，请删除这条建议后重新识别。")
      return false
    }
    if (action === "remove") {
      if (!hasDuplicateFootprint(target,items)) {
        setError("对应的重复轮廓已变化，请重新识别。")
        return false
      }
      const edits = editBuildings(snapshot.edits,[target],"excluded",target.properties.door_number)
      return save({ edits, ids:[], message:"已确认移除轮廓" })
    }
    if (!item.outline) return false
    const edits = editBuildings(snapshot.edits,[target],"confirmed",target.properties.door_number,item.outline)
    return save({ edits, ids:[target.properties.id], message:"已确认重画轮廓" })
  }

  function startDrawing(replace: boolean) {
    entryLocated.current = true
    layer.current?.frameForDrawing(replace ? chosen : [])
    setCourtyard(null)
    setDraft({ replace, paths: [[]], arc: false, via: null })
    setError(""); setNotice("")
  }

  function startCourtyardEdit(building: CurrentBuilding, ref?: CourtyardRef) {
    const [x,y] = polygons(building.geometry)[ref?.polygonIndex ?? 0][0][0]
    const id = building.properties.id
    entryLocated.current = true
    layer.current?.frameForDrawing([id])
    chooseBuildings([id])
    setDraft({ replace:false, paths:[[]], arc:false, via:null,
      courtyard:{ building, ref, anchor:[x,y,building.properties.display_height_m] } })
    setError(""); setNotice("")
  }

  const undoStroke = useCallback(() => {
    if (!draft) return
    const paths = [...draft.paths]
    if (!draft.via) {
      const last = paths.pop()!
      if (last.length || !paths.length) paths.push(last.slice(0,-1))
    }
    setDraft({ ...draft, paths, arc:false, via:null }); setError("")
  }, [draft])

  function savePendingDoor() {
    if (selected.length !== 1 || door.trim() === currentDoor) return false
    const edits = editBuildings(snapshot.edits,selected,first.properties.status,door.trim() || null)
    save({ edits, message:"门牌已保存到本机" })
    return true
  }

  const saveCurrent = useEffectEvent(() => {
    if (!data) return
    if (draft) {
      if (draft.arc) setError("请完成当前圆弧，或改用直线后保存。")
      else finishDrawing()
    } else if (!savePendingDoor()) {
      setNotice("没有待保存的修改")
    }
  })

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey) return
      if (doorLink) {
        if (event.key === "Escape") {
          event.preventDefault()
          setDoorLink(null)
        }
        return
      }
      const mod = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()
      if (mod && !event.shiftKey && key === "s") {
        event.preventDefault()
        if (!event.repeat) saveCurrent()
        return
      }
      const target = event.target
      if (target instanceof Element && (target.closest("input, textarea, select, [role='textbox']") ||
        (!mod && target.closest("[data-building-survey], .map-door-labels")))) return
      if (target instanceof HTMLElement && target.isContentEditable) return
      let action: () => void
      if (mod) {
        if ((key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey)) {
          if (draft || !snapshot.future.length) return
          action = redoSaved
        } else {
          if (key !== "z" || !(draft ? draft.paths[0].length : snapshot.past.length)) return
          action = draft ? undoStroke : undoSaved
        }
      } else {
        if (draft || event.shiftKey || (!courtyardBuilding && !selected.length) || (event.key !== "Delete" && event.key !== "Backspace")) return
        action = courtyardBuilding ? deleteCourtyard : deleteSelected
      }
      event.preventDefault()
      if (!event.repeat) action()
    }
    window.addEventListener("keydown", onShortcut)
    return () => window.removeEventListener("keydown", onShortcut)
  }, [draft, doorLink, selected.length, snapshot.past.length, snapshot.future.length, undoStroke, undoSaved, redoSaved, courtyardBuilding, deleteCourtyard, deleteSelected])

  function closeWithArc() {
    if (!draft?.via) return
    const last = draft.paths[draft.paths.length-1]
    const closed = [...last,{ point:last[0].point, via:draft.via }]
    const paths = [...draft.paths.slice(0,-1),closed]
    try {
      finishOutline(paths)
      setDraft({ ...draft, paths, arc:false, via:null }); setError("")
    } catch (err) { setError(String(err)) }
  }

  function finishDrawing() {
    if (!draft || !data) return
    try {
      if (draft.courtyard) {
        const { building, ref } = draft.courtyard
        const p = building.properties
        const outline = finishCourtyard(building,draft.paths[0],ref)
        const edits = editBuildings(snapshot.edits,[building],p.status,p.door_number,outline)
        if (save({ edits, ids:[p.id], message:ref ? "天井已重画并保存到本机" : "天井已新增并保存到本机" })) setDraft(null)
        return
      }
      const outline = finishOutline(draft.paths,0)
      let edits = snapshot.edits
      let created = snapshot.created ?? []
      let id: string
      if (draft.replace) {
        if (!first) throw new Error("请选择要重画的轮廓。")
        id = first.properties.id
        edits = editBuildings(edits,selected,"pending", selected.length === 1 ? first.properties.door_number : null,outline)
      } else {
        const number = String(created.length+1).padStart(4,"0")
        const feature = newBuilding(outline,"手绘-"+number,units)
        id = feature.properties.id
        created = [...created,feature]
      }
      if (save({ edits, ids:[id], created, message:"轮廓已保存到本机",
        mergedId:draft.replace && selected.length > 1 ? id : undefined })) setDraft(null)
    } catch (err) { setError(String(err)) }
  }

  const active = scoped.filter(b => b.properties.status !== "excluded")
  function frameBuildingOverview(buildings: CurrentBuilding[]) {
    setSinglePreview(false)
    chooseBuildings([])
    setDocumentFocus(buildings.map(({ properties }) => properties.id))
  }
  function viewAllDoorBuildings() {
    setDoorFilter(defaultDoorFilter)
    frameBuildingOverview(doorEntries.filter(info => matchesDoorFilter(info, defaultDoorFilter)).map(info => info.building))
  }
  function focusDocumentTargets(handles: readonly string[]) {
    if (!controller || !handles.length) return 0
    const targets = new Set(handles)
    const matches = active.filter(({ properties }) =>
      targets.has(properties.id) || properties.cad_handles.some(handle => targets.has(handle)))
    if (!matches.length) return 0
    const ids = matches.map(({ properties }) => properties.id)
    setChangedOnly(false)
    chooseBuildings(ids)
    setDocumentFocus(ids)
    return ids.length
  }
  function focusDocumentTarget(handle: string) {
    return focusDocumentTargets([handle]) > 0
  }
  function surveyBuildingName(handle: string) {
    const building = items.find(({ properties }) => properties.id === handle || properties.cad_handles.includes(handle))
    return building ? `建筑 ${building.properties.cad_code}` : `CAD ${handle}`
  }
  function focusRelicSite(name: string) {
    if (!controller) return false
    setShowRelics(true)
    controller.showCulturalRelics(true, showRelicBoundaries)
    return controller.focusCulturalRelic(name)
  }
  const unitOptions = [...units].sort((a,b) => a.unit-b.unit)
  const confirmedCount = scoped.filter(b => b.properties.status === "confirmed").length
  const excludedCount = scoped.filter(b => b.properties.status === "excluded").length
  function setReviewStatus(buildings: CurrentBuilding[], status: ReviewEdit["status"]) {
    const targets = buildings.filter(b => b.properties.status !== status)
    if (!targets.length) return
    const verb = status === "confirmed" ? "确认" : status === "excluded" ? "排除" : "恢复"
    if (targets.length > 1 && !window.confirm(`将${verb}筛选出的 ${targets.length} 个建筑，可撤销。继续吗？`)) return
    const edits = { ...snapshot.edits }
    for (const { properties:p } of targets) {
      edits[p.id] = { ...edits[p.id], members:p.members, door:p.door_number, status }
    }
    save({ edits, ids:[], message:`已${verb} ${targets.length} 个建筑` })
  }

  function exportBuildings(features: CurrentBuilding[], label: string) {
    download(JSON.stringify({type:"FeatureCollection", version:data?.version,features}),`铜山古城-单体建筑-${label}.geojson`)
  }
  const cad = [...new Set(selected.flatMap(b => b.properties.cad_handles))]
  const doors = [...new Set(selected.flatMap(b => b.properties.door_candidates))]
  const forms = [...new Set(cad.flatMap(handle => surveysForBuilding(handle, surveyReviews)))]
  const matchedDoors = [...new Set(cad.map(h => doorPair(h)?.paired).filter(n => !!n))]
  const selectedDoors = [...new Set(selected.map(({ properties:p }) => p.group_door || p.door_number || p.cad_door).filter(Boolean))]
  const pendingDoors = doors.filter(n => !matchedDoors.includes(n))
  const surveyNotes = cad.flatMap(h => {
    const id = doorPair(h)?.survey
    return id ? [id + " · " + surveyMatchLabel(h,id,surveyReviews)] : []
  })
  const inDocuments = documentList === "archives" || documentList === "surveys" || documentList === "relics"
  const documentTitle = documentList === "archives" ? "历史档案" : documentList === "surveys" ? "普查表" :
    documentList === "relics" ? "文物" : "资料"
  const legend = activeClassification ? [] : showingSurveyMap ? [
    { color:surveyEvidenceColors.verified, label:"定位图匹配 / 人工确认" },
    { color:surveyEvidenceColors.review, label:"关联待核" },
  ] : showingDocumentedMap ? [
    { color:surveyEvidenceColors.verified, label:"普查表已匹配" },
    { color:surveyEvidenceColors.review, label:"普查表待核" },
    { color:historicArchiveColor, label:"历史档案已定位" },
  ] : showingDoorMap ? Object.values(doorStatuses) : showingCourtyardMap ? Object.values(courtyardEvidence) : [
    { color:tones.pending, label:"待核" },
    { color:tones.merged, label:"已打组" },
    { color:tones.confirmed, label:"已确认" },
    { color:"#e7b46c", label:"文保补录" },
  ]
  return (
    <aside aria-label="单体建筑" className="building-workbench flex min-h-0 w-[330px] shrink-0 flex-col border-r border-ink-700 bg-ink-900">
      <header className="building-workbench-header shrink-0 space-y-2.5 border-b border-ink-700 px-3 pb-2.5 pt-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-serif2 text-base leading-5 text-paper">单体建筑</h2>
            <p className="mt-1.5 text-[11px] tabular-nums leading-4 text-sand/80">{data ?
              <><span className="font-medium text-paper">{scoped.length-excludedCount} 个建筑</span> · {confirmedCount} 已确认 · {excludedCount} 已排除</> :
              "正在读取建筑图层…"}</p>
          </div>
          {!draft && <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" className="building-workbench-draw" disabled={!data || !controller || !!doorLink}
              aria-label="绘制新建筑" onClick={()=>startDrawing(false)}><Plus size={14} aria-hidden="true" />绘制</button>
            <Popover>
              <PopoverTrigger asChild>
                <button type="button" className="building-workbench-tool" aria-label="显示与筛选选项" title="显示与筛选选项"
                  data-active={changedOnly || onlyFlagged || showOriginal || showRelicBoundaries ? "true" : undefined}>
                  <SlidersHorizontal size={15} aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" aria-label="显示与筛选选项" className={menu+" w-56 space-y-3 p-3 text-xs"}>
                <section className="space-y-2" aria-label="地图显示">
                  <h3 className="font-medium text-paper">地图显示</h3>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={showRelics} onChange={e => setShowRelics(e.target.checked)} /> 文物标注</label>
                  <label className="flex items-center gap-2"><input type="checkbox" disabled={!showRelics} checked={showRelicBoundaries} onChange={e => setShowRelicBoundaries(e.target.checked)} /> 保护范围与建控地带</label>
                  {!referenceMap && !activeClassification && <label className="flex items-center gap-2"><input type="checkbox" checked={showOriginal} onChange={e=>setShowOriginal(e.target.checked)} /> 对照改前边线</label>}
                </section>
                {!referenceMap && <section className="space-y-2 border-t border-ink-700 pt-2.5" aria-label="列表筛选">
                  <h3 className="font-medium text-paper">列表筛选</h3>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={changedOnly} onChange={e=>{setChangedOnly(e.target.checked); chooseBuildings([])}} /> 只看修线</label>
                  {!documentList && <label className="flex items-center gap-2"><input type="checkbox" checked={onlyFlagged} onChange={e=>{setOnlyFlagged(e.target.checked);setListLimit(100)}} /> 可疑项</label>}
                </section>}
                {!activeClassification && <section className="space-y-1.5 border-t border-ink-700 pt-2.5" aria-label="图例">
                  <h3 className="font-medium text-paper">图例</h3>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                    {[...legend, {color:"#ffc954",label:"已选"},
                      ...(showRelics && showRelicBoundaries ? [{color:"#ff786f",label:"保护范围"},{color:"#6ee6a2",label:"建设控制地带"}] : [])
                    ].map(({color,label}) => <span className="inline-flex items-center gap-1.5" key={label}>
                      <span className="h-0.5 w-3" style={{backgroundColor:color}} aria-hidden="true" />{label}
                    </span>)}
                  </div>
                </section>}
              </PopoverContent>
            </Popover>
          </div>}
        </div>
        {!draft && <nav aria-label="单体建筑视图" className="building-workbench-tabs">
          <button type="button" className="building-workbench-tab" aria-label="建筑列表" aria-pressed={!documentList}
            onClick={() => setDocumentList(null)}>建筑</button>
          <button type="button" className="building-workbench-tab" aria-label="门牌筛选" aria-pressed={showingDoorMap}
            disabled={!data || !controller} onClick={() => {
              if (showingDoorMap) return
              setDocumentList("doors")
              viewAllDoorBuildings()
            }}>门牌</button>
          <button type="button" className="building-workbench-tab" aria-label="院落归组" aria-pressed={showingCourtyardMap}
            disabled={!data || !controller} onClick={() => {
              if (showingCourtyardMap) return
              chooseBuildings([])
              setSinglePreview(false)
              setDocumentList("courtyards")
            }}>院落</button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="building-workbench-tab" aria-label="资料目录"
                data-current={inDocuments ? "true" : undefined}>{documentTitle}<ChevronDown size={12} aria-hidden="true" /></button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={menu+" w-36"}>
              <DropdownMenuItem className={menuItem} disabled={!data || !controller} aria-current={documentList === "surveys"}
                onSelect={() => { setDocumentList("surveys"); frameBuildingOverview(surveyMap.buildings) }}>建筑普查表</DropdownMenuItem>
              <DropdownMenuItem className={menuItem} aria-current={documentList === "archives"}
                onSelect={() => setDocumentList("archives")}>历史建筑档案</DropdownMenuItem>
              <DropdownMenuItem className={menuItem} aria-current={documentList === "relics"}
                onSelect={() => setDocumentList("relics")}>不可移动文物</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>}
        {draft && <div className="rounded-md border border-[#ffc954]/50 p-2 space-y-2">
          <p className="text-xs text-paper">{draft.courtyard
            ? `建筑 ${draft.courtyard.building.properties.cad_code} · ${draft.courtyard.ref ? "重画天井" : "添加天井"}`
            : `${draft.replace ? `将选中的 ${selected.length} 个轮廓重画为一栋` : "绘制新建筑"} · ${draft.paths.length === 1 ? "外圈" : `天井 ${draft.paths.length-1}`}`}</p>
          <p className="text-xs text-sand" aria-live="polite">{draft.arc ? (draft.via ? "点击圆弧终点。" : "点击弯曲边缘上的一个点。") :
            draft.courtyard && !draft.paths[0].length ? "在建筑外圈内点击天井的第一个角。" :
            draft.paths[0].length ? "绘制高度已锁定。画出第一条边后，Shift＋点击可让下一条边与上一条直边垂直。" : `点击屋面定高，绘制平面上抬 ${MANUAL_OUTLINE_LIFT_M} 米。`} 已放置 {draft.paths[draft.paths.length-1].length} 个折点。</p>
          <div className="flex gap-1.5 flex-wrap">
            <button className={btn} aria-pressed={draft.arc} disabled={!draft.paths[draft.paths.length-1].length} onClick={()=>{setDraft({...draft,arc:!draft.arc,via:null}); setError("")}}>{draft.arc ? "改用直线" : "下一段用圆弧"}</button>
            {draft.via && draft.paths[draft.paths.length-1].length >= 2 && <button className={btn} onClick={closeWithArc}>圆弧接回起点</button>}
            <button className={btn} aria-keyshortcuts="Control+z Meta+z" title="Ctrl+Z / ⌘Z" disabled={!draft.paths[0].length} onClick={undoStroke}>撤回一笔</button>
            {!draft.courtyard && <button className={btn} title="外圈画完后也可 Alt＋点击天井第一个角"
              disabled={draft.arc || !draft.paths.at(-1)?.length} onClick={()=>startCourtyard()}>添加天井</button>}
          </div>
          <div className="flex gap-2">
            <button className={btn+" text-[#ffc954]"} aria-keyshortcuts="Control+s Meta+s" title="Ctrl+S / ⌘S"
              disabled={draft.arc || !draft.paths.at(-1)?.length} onClick={()=>finishDrawing()}>{draft.courtyard ? "保存天井" : "保存轮廓"}</button>
            <button className={btn} onClick={()=>{setDraft(null);setError("")}}>取消绘制</button>
          </div>
        </div>}
        {!draft && !documentList && <>
          {!doorLink && <div role="group" aria-label="地图着色" className="building-workbench-tabs !grid-cols-3">
            <button type="button" className="building-workbench-tab" aria-pressed={mapStyle === "review"}
              onClick={() => changeMapStyle("review")}>审核状态</button>
            {(["type","action"] as const).map(view => <button key={view} type="button" className="building-workbench-tab"
              aria-pressed={mapStyle === view} onClick={() => changeMapStyle(view)}>{classificationViewLabels[view]}</button>)}
          </div>}
          {activeClassification && classificationSummary && <BuildingClassificationLegend view={activeClassification}
            unitFilter={unitFilter} statistics={classificationSummary} selectedCategory={classificationFilter}
            onCategoryChange={changeClassificationFilter} />}
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sand/65" aria-hidden="true" />
            <input type="search" className={field+" pl-8"} value={search} onChange={e => { setSearch(e.target.value); setListLimit(100) }}
              aria-label="搜索单体建筑" placeholder="建筑编号、门牌、普查编号或 CAD 句柄" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <select className={field} aria-label="审核状态" value={statusFilter} onChange={e => {
              setStatusFilter(e.target.value as typeof statusFilter); setListLimit(100); chooseBuildings([])
            }}>
              <option value="all">全部状态</option>
              <option value="grouped">已打组</option>
              {(["pending","confirmed","excluded"] as const).map(status => <option key={status} value={status}>{labels[status]}</option>)}
            </select>
            <select className={field} aria-label="建筑分区" value={unitFilter} onChange={e => onUnitFilterChange(e.target.value)}>
              <option value="all">全部分区</option>
              {unitOptions.map(unit => <option key={unit.unit} value={unit.unit}>{unit.name}</option>)}
              <option value="null">未分区</option>
            </select>
          </div>
        </>}
      </header>
      {error && <div role="alert" className="p-2 text-xs text-red-300">{error} {!data && <button className={btn} onClick={() => setRevision(n=>n+1)}>重新读取</button>}</div>}
      {!draft && documentList === "archives" && <HistoricArchiveList focus={focusDocumentTarget} clearSelection={() => chooseBuildings([])} />}
      {showingSurveyMap && <BuildingSurveyList focus={focusDocumentTargets} clearSelection={() => chooseBuildings([])}
        buildingName={surveyBuildingName} overviewCount={surveyMap.buildings.length} reviews={surveyReviews} onReview={reviewSurveyAssociation}
        focusOverview={() => frameBuildingOverview(surveyMap.buildings)} />}
      {showingDoorMap && data && <BuildingDoorList filter={doorFilter} results={doorMap.matches} unmatched={doorMap.unmatched}
        focus={focusDocumentTarget} focusCandidates={focusDocumentTargets} canFit={doorMap.buildings.length > 0}
        fit={() => frameBuildingOverview(doorMap.buildings)} showAll={viewAllDoorBuildings} onFilterChange={filter => {
          if (filter.status === "unmatched" && unitFilter !== "all") onUnitFilterChange("all")
          setDoorFilter(filter)
          chooseBuildings([])
        }} />}
      {courtyardMap && <BuildingCourtyardList query={courtyardQuery} results={courtyardMap.results}
        onQueryChange={query => { setCourtyardQuery(query); chooseBuildings([]) }}
        fit={() => frameBuildingOverview(courtyardMap.buildings)} focus={focusDocumentTargets} />}
      {!draft && documentList === "relics" && <CulturalRelicList focus={focusDocumentTarget} focusSite={focusRelicSite} />}
      {!draft && !documentList && <section aria-label="建筑列表结果" className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-ink-700 px-3 py-1.5 text-[11px]">
          <span className="whitespace-nowrap tabular-nums text-sand/85" aria-live="polite">{filteredBuildings.length} 个匹配</span>
          <div className="flex min-w-0 items-center gap-1.5">
            <label className="building-workbench-chip">
              <input type="checkbox" className="sr-only" checked={onlySurveyed} onChange={e=>{
                setOnlySurveyed(e.target.checked)
                setListLimit(100)
                chooseBuildings([])
              }} />
              <span>有调查资料</span>
            </label>
            {focusResults && <button type="button" className="building-workbench-tool" disabled={!focusResults.length}
              aria-label="定位筛选结果" title="定位筛选结果"
              onClick={() => setDocumentFocus(focusResults.map(({ properties }) => properties.id))}><Crosshair size={14} aria-hidden="true" /></button>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="building-workbench-inline" aria-label="批量操作" disabled={!filteredBuildings.length}>
                  批量<ChevronDown size={12} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={menu}>
                {statusFilter === "excluded"
                  ? <DropdownMenuItem className={menuItem} onSelect={() => setReviewStatus(filteredBuildings,"pending")}>恢复筛选结果</DropdownMenuItem>
                  : <>
                    <DropdownMenuItem className={menuItem} onSelect={() => setReviewStatus(filteredBuildings,"confirmed")}>确认筛选结果</DropdownMenuItem>
                    <DropdownMenuItem className={menuItem+" text-red-300"} onSelect={() => setReviewStatus(filteredBuildings,"excluded")}>排除筛选结果</DropdownMenuItem>
                  </>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="building-workbench-scroll min-h-0 flex-1 overflow-y-auto px-2">
        {filteredBuildings.slice(0, listLimit).map(({properties:p}) => <div key={p.id} className="building-workbench-row">
          {p.status === "excluded" ? <>
            <span className="flex-1 px-2 py-2 text-xs text-sand">{p.cad_code} · {p.door_number || p.cad_door || labels.excluded}</span>
            <button className={btn} aria-label={`恢复建筑 ${p.cad_code}`} onClick={() => setReviewStatus(items.filter(b => b.properties.id === p.id),"pending")}>恢复</button>
          </> : <>
            <button type="button" aria-pressed={chosen.includes(p.id)} onClick={() => toggle(p.id)}
              className="building-workbench-row-select">
              <span className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-medium tabular-nums">{p.cad_code}</span>
                <span className="truncate text-[11px] text-sand/85">{p.group_door || p.heritage?.name || p.door_number || p.cad_door || p.door_candidates.join(" / ")}</span>
              </span>
              <span className="mt-0.5 block truncate text-[10px] text-sand/75">{p.heritage ? p.heritage.part :
                [p.unit ? `${String(p.unit).padStart(2,"0")} 单元` : "", p.manually_drawn ? "手工绘制" : p.wall_edits ? "已修线" : "原线"].filter(Boolean).join(" · ")}
                {p.group_id && " · 已打组"}</span>
              <span className="building-workbench-row-status" data-status={p.status}>
                {labels[p.status]}
              </span>
            </button>
            <button type="button" className="building-workbench-tool" title={`定位建筑 ${p.cad_code}`} aria-label={`定位建筑 ${p.cad_code}`}
              onClick={() => controller?.focusCurrentRoof(p.id)}><Crosshair size={14} aria-hidden="true" /></button>
          </>}
        </div>)}
        {filteredBuildings.length > listLimit && <button className={btn} onClick={() => setListLimit(n => n + 100)}>显示更多（{listLimit} / {filteredBuildings.length}）</button>}
        {data && !filteredBuildings.length && <p className="p-2 text-xs text-sand/60">没有匹配的候选建筑</p>}
        </div>
      </section>}
      {!draft && !doorLink && (courtyardBuilding || selected.length > 0) && <section aria-label="选中建筑操作"
        className="building-workbench-selection max-h-[38%] shrink-0 space-y-2 overflow-y-auto border-t border-ink-700 px-3 py-2 text-xs text-sand/85">
        <div className="flex justify-between items-center gap-2">
          {courtyardBuilding ? <strong className="text-[#ff82c8]">已选天井内圈 · 建筑 {courtyardBuilding.properties.cad_code}</strong> :
            <strong>已选 {selected.length} 个对象</strong>}
          <button type="button" className="building-workbench-tool shrink-0" aria-label="取消选中" title="取消选中"
            onClick={() => chooseBuildings([])}><X size={14} aria-hidden="true" /></button>
        </div>
        {courtyardBuilding && courtyard && <div className="flex flex-wrap gap-2">
          <button className={btn} title="重画选中的天井" onClick={() => startCourtyardEdit(courtyardBuilding,courtyard)}>编辑</button>
          <button className={btn+" text-red-300"} title="仅删除选中的天井" aria-keyshortcuts="Delete Backspace" onClick={deleteCourtyard}>删除</button>
        </div>}
        {selectedGroup && <p>{first.properties.group_door ? `组门牌 ${first.properties.group_door}` : "建筑组"} · {activeGroupMembers.length} 个体块{selectedGroup.unit == null ? "" : ` · ${String(selectedGroup.unit).padStart(2,"0")} 分区`}{selectedGroup.boundaryReview ? " · 分区边界待复核" : ""}</p>}
        {selected.length === 1 && first.properties.heritage && <p>
          {first.properties.heritage.name} · {first.properties.heritage.part} · {first.properties.heritage.method ?? `来源 ${first.properties.heritage.drawing}`}
        </p>}
        {selected.length > 0 && <div className="flex flex-wrap gap-2">
          {(selected.length === 1 || selected.every(b => !b.properties.group_id)) &&
            <button className={btn} aria-expanded={showBuildingEdit} onClick={() => setShowBuildingEdit(!showBuildingEdit)}>编辑</button>}
          {selected.length > 1 && !selectedGroup &&
            <button type="button" className={btn+" border-[#ffc954]/60 text-[#ffc954]"} aria-expanded={groupDoorDraft !== null}
              onClick={() => setGroupDoorDraft(selectedDoors.length === 1 ? selectedDoors[0] ?? "" : "")}>打组</button>}
          {selectedGroup && selected.length < activeGroupMembers.length &&
            <button className={btn} onClick={selectWholeGroup}>选中整组</button>}
          {selectedGroup && <>
            <button type="button" className={btn} aria-expanded={groupDoorDraft !== null}
              onClick={() => setGroupDoorDraft(first.properties.group_door ?? (selectedDoors.length === 1 ? selectedDoors[0] ?? "" : ""))}>设置组门牌</button>
            <button className={btn} onClick={ungroupSelected}>解组</button>
          </>}
          <button className={btn+" text-red-300"} aria-keyshortcuts="Delete Backspace" title={`删除所选 ${selected.length} 个建筑`} onClick={deleteSelected}>删除</button>
        </div>}
        {groupDoorDraft !== null && <form className="space-y-2 border-t border-ink-700 pt-2"
          onSubmit={event => { event.preventDefault(); saveGroupDoor(groupDoorDraft) }}>
          <label className="block">
            <span className="font-medium text-paper">组门牌</span>
            <input className={field+" mt-1"} value={groupDoorDraft} placeholder="例如 D314（可留空）"
              onChange={event => setGroupDoorDraft(event.target.value)} />
          </label>
          {selectedDoors.length > 1 && <p className="text-sand/80">所选体块已有门牌 {selectedDoors.join("、")}，请核对整组使用的门牌。</p>}
          <div className="flex gap-2">
            <button type="submit" className={btn+" text-[#ffc954]"}>{selectedGroup ? "保存组门牌" : "确认打组"}</button>
            <button type="button" className={btn} onClick={() => setGroupDoorDraft(null)}>取消设置</button>
          </div>
        </form>}
        {selected.length > 0 && showBuildingEdit && <div className="space-y-2 border-t border-ink-700 pt-2">
          <div className="flex flex-wrap gap-2">
            <button className={btn} onClick={()=>startDrawing(true)}>{selected.length > 1 ? "重画为一栋" : "重画轮廓"}</button>
            {selected.length === 1 && <button className={btn} onClick={() => startCourtyardEdit(first)}>添加天井</button>}
          </div>
          <p>{cad.length} 个 CAD 块 · 平面面积 {selected.reduce((sum,b)=>sum+b.properties.area_m2,0).toFixed(1)} m² · 修正 {selected.reduce((sum,b)=>sum+b.properties.wall_edits,0)} 条边</p>
          {selected.length === 1 && selectedGroup && <p>体块 {first.properties.cad_code} · 轮廓标高 {first.properties.display_height_m.toFixed(2)} m</p>}
          {matchedDoors.length > 0 && <p>纠正 CAD 配对门牌 · {matchedDoors.join("、")}</p>}
          {pendingDoors.length > 0 && <p>CAD 门牌待核 · {pendingDoors.join("、")}</p>}
          {!doors.length && <p>CAD 门牌 · 暂无落入轮廓的编号</p>}
          {forms.length > 0 && <p>关联 CAD 块的普查线索 · {forms.join("、")}</p>}
          {surveyNotes.length > 0 && <p>{[...new Set(surveyNotes)].join("；")}</p>}
          <details><summary className="cursor-pointer">来源 CAD 块（{cad.length}）</summary><p className="mt-1 break-words">{cad.join("、") || "无相交 CAD 块"}</p></details>
          {selected.length === 1 && <label className="block">核实门牌（可留空）
            <input className={field+" mt-1"} value={door} onChange={e=>setDoor(e.target.value)}
              onBlur={event => {
                if (!(event.relatedTarget instanceof HTMLElement && event.relatedTarget.dataset.confirmBuilding)) savePendingDoor()
              }}
              onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur() } }} />
          </label>}
          {selected.length === 1 && <div className="flex gap-2 flex-wrap">
            <button className={btn} data-confirm-building="true" onClick={()=>edit("confirmed")}>{selectedGroup ? "确认本体块" : "确认本栋"}</button>
            <label className="flex items-center gap-1"><input type="checkbox" checked={singlePreview}
              onChange={e => setSinglePreview(e.target.checked)} /> 仅看本栋</label>
            {first.properties.members.length > 1 && <button className={btn} onClick={()=>{
              const changes = {...snapshot.edits}
              delete changes[first.properties.id]
              const nextGroups = selectedGroup && selectedGroupId ? { ...groups, [selectedGroupId]:{
                ...selectedGroup, members:[...new Set([...selectedGroup.members,...first.properties.members])],
              } } : undefined
              save({ edits:changes, ids:[], message:"已拆回来源轮廓", groupChange:nextGroups ? { groups:nextGroups } : undefined })
            }}>拆回来源轮廓</button>}
          </div>}
        </div>}
      </section>}
      <BuildingVisionReview key={unitFilter} controller={data ? controller : null} buildings={scoped} buttonClass={btn} enabled={!draft && !doorLink}
        open={visionOpen} onOpenChange={setVisionOpen} onConfirm={confirmVision} />
      <footer className="mt-auto flex shrink-0 items-center justify-between gap-1.5 border-t border-ink-700 px-2 py-1.5">
        <button className="building-workbench-inline" aria-keyshortcuts="Control+z Meta+z"
          title={snapshot.past.at(-1)?.action ? `撤销 · ${snapshot.past.at(-1)?.action}` : "撤销 · Ctrl+Z / ⌘Z"}
          disabled={!snapshot.past.length || !!draft || !!doorLink} onClick={undoSaved}>撤销</button>
        <button className="building-workbench-inline" aria-keyshortcuts="Control+Shift+z Meta+Shift+z Control+y"
          title={snapshot.future.at(-1)?.action ? `重做 · ${snapshot.future.at(-1)?.action}` : "重做 · Ctrl+Shift+Z"}
          disabled={!snapshot.future.length || !!draft || !!doorLink} onClick={redoSaved}>重做</button>
        <span role="status" className="min-w-0 flex-1 text-[10px] text-sand/85">{draft ? "草稿未保存" : notice || "本机保存"}</span>
        <button type="button" className="building-workbench-inline" disabled={!!draft || !!doorLink} aria-expanded={visionOpen && !draft && !doorLink}
          aria-controls="building-vision-tools" aria-label="DeepSeek 辅助识别" onClick={() => setVisionOpen(!visionOpen)}>
          <Sparkles size={12} aria-hidden="true" />识别
        </button>
        <details className="relative shrink-0">
          <summary className="building-workbench-inline cursor-pointer">导出<ChevronDown size={12} aria-hidden="true" /></summary>
          <div className="absolute bottom-full right-0 mb-1 grid gap-1 whitespace-nowrap rounded border border-ink-600 bg-ink-900 p-1">
            <button className={btn} disabled={!data || !!draft} onClick={() => exportBuildings(active,"现状图层")}>导出现状图层</button>
            <button className={btn} disabled={!data || !!draft} onClick={() => exportBuildings(active.filter(b=>b.properties.status==="confirmed"),"已确认")}>导出已确认</button>
            <button className={btn} disabled={!data || !!draft} onClick={() => exportBuildings(items,"全部审核结果")}>导出全部审核结果</button>
          </div>
        </details>
      </footer>
    </aside>
  )
}
