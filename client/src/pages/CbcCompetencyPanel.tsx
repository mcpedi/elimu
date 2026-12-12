import { useMemo, useState } from "react";
import { BookOpenCheck, CheckCircle2, ClipboardList, Loader2, Plus, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";

const today = new Date().toISOString().slice(0, 10);
const levelDetails = [
  { value: "below", short: "BE", title: "Below expectations", rubricKey: "belowDescriptor", tone: "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-100" },
  { value: "approaching", short: "AE", title: "Approaching expectations", rubricKey: "approachingDescriptor", tone: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-100" },
  { value: "meeting", short: "ME", title: "Meeting expectations", rubricKey: "meetingDescriptor", tone: "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900/50 dark:bg-sky-950/30 dark:text-sky-100" },
  { value: "exceeding", short: "EE", title: "Exceeding expectations", rubricKey: "exceedingDescriptor", tone: "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-100" },
] as const;

type PerformanceLevel = (typeof levelDetails)[number]["value"];

const initialRubric = {
  subjectId: "",
  academicYearId: "",
  termId: "",
  title: "",
  belowDescriptor: "The learner needs significant support to demonstrate this competency.",
  approachingDescriptor: "The learner demonstrates parts of the competency with guidance.",
  meetingDescriptor: "The learner consistently demonstrates the expected competency independently.",
  exceedingDescriptor: "The learner applies the competency confidently in new or more complex situations.",
};

function LevelPill({ level }: { level: string }) {
  const item = levelDetails.find(option => option.value === level);
  if (!item) return <span>{level}</span>;
  return <span className={`inline-flex rounded-full border px-2.5 py-1 text-[10px] font-bold ${item.tone}`}>{item.short} · {item.title}</span>;
}

function EmptyState({ children }: { children: string }) {
  return <p className="rounded-xl border border-dashed border-emerald-950/12 p-4 text-sm leading-6 text-slate-500 dark:border-white/12 dark:text-slate-400">{children}</p>;
}

export default function CbcCompetencyPanel() {
  const config = trpc.school.academics.config.useQuery();
  const [classId, setClassId] = useState("");
  const workspace = trpc.school.cbc.workspace.useQuery({ classId: Number(classId) }, { enabled: Boolean(classId) });
  const progressDashboard = trpc.school.cbc.progressDashboard.useQuery({ classId: Number(classId) }, { enabled: Boolean(classId) });
  const utils = trpc.useUtils();
  const [rubricForm, setRubricForm] = useState(initialRubric);
  const [strandForm, setStrandForm] = useState({ rubricId: "", strandName: "", subStrandName: "", learningOutcome: "" });
  const [evidenceForm, setEvidenceForm] = useState({ rubricId: "", strandId: "", studentId: "", performanceLevel: "meeting" as PerformanceLevel, assessmentDate: today, evidence: "" });
  const selectedRubricId = evidenceForm.rubricId || strandForm.rubricId;
  const selectedRubric = workspace.data?.rubrics.find(item => item.id === Number(selectedRubricId));
  const strandOptions = useMemo(() => workspace.data?.strands.filter(item => item.rubricId === Number(evidenceForm.rubricId)) ?? [], [workspace.data?.strands, evidenceForm.rubricId]);
  const learners = trpc.school.cbc.learners.useQuery({ classId: Number(selectedRubric?.classId ?? 0) }, { enabled: Boolean(selectedRubric) });

  const refresh = () => {
    void utils.school.cbc.workspace.invalidate();
    void utils.school.academics.config.invalidate();
  };
  const createRubric = trpc.school.cbc.createRubric.useMutation({
    onSuccess: () => { toast.success("CBC rubric saved."); setRubricForm(initialRubric); refresh(); },
    onError: error => toast.error(error.message),
  });
  const createStrand = trpc.school.cbc.createStrand.useMutation({
    onSuccess: () => { toast.success("Strand and learning outcome saved."); setStrandForm(current => ({ ...current, strandName: "", subStrandName: "", learningOutcome: "" })); refresh(); },
    onError: error => toast.error(error.message),
  });
  const recordEvidence = trpc.school.cbc.recordEvidence.useMutation({
    onSuccess: () => { toast.success("Learner competency evidence saved."); setEvidenceForm(current => ({ ...current, evidence: "", studentId: "" })); refresh(); },
    onError: error => toast.error(error.message),
  });

  const classes = config.data?.classes ?? [];
  const subjects = config.data?.subjects.filter(item => item.isActive) ?? [];
  const academicYears = config.data?.academicYears ?? [];
  const terms = config.data?.terms.filter(item => !rubricForm.academicYearId || item.academicYearId === Number(rubricForm.academicYearId)) ?? [];
  const rubricRows = workspace.data?.rubrics ?? [];
  const strandRows = workspace.data?.strands ?? [];
  const evidenceRows = workspace.data?.observations ?? [];
  const observationsForClass = evidenceRows.filter(row => !classId || rubricRows.some(rubric => rubric.id === row.rubricId));

  return <div className="space-y-5">
    <div className="rounded-2xl border border-emerald-950/8 bg-gradient-to-r from-[#0d4437] to-[#1b6551] p-5 text-white shadow-[0_18px_42px_-24px_rgba(7,53,40,0.6)] sm:p-6">
      <div className="flex items-start gap-3"><div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/12 text-[#e4bd69]"><Sparkles className="h-5 w-5" /></div><div><p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#e4bd69]">Competency-based curriculum</p><h3 className="mt-1 text-xl font-semibold tracking-[-0.03em]">CBC rubrics & strand tracking</h3><p className="mt-1 max-w-3xl text-sm leading-6 text-emerald-50/75">Set clear performance descriptors, break learning areas into strands and outcomes, then record dated evidence against each learner. Levels use BE, AE, ME and EE.</p></div></div>
      <div className="mt-5 grid gap-3 sm:grid-cols-[minmax(220px,360px)_1fr] sm:items-end">
        <div><Label className="text-emerald-50">Class workspace</Label><Select value={classId} onValueChange={value => { setClassId(value); setEvidenceForm(current => ({ ...current, rubricId: "", strandId: "", studentId: "" })); setStrandForm(current => ({ ...current, rubricId: "" })); }}><SelectTrigger className="mt-2 rounded-xl border-white/20 bg-white text-[#143b31]"><SelectValue placeholder="Select a class to view or set up CBC tracking" /></SelectTrigger><SelectContent>{classes.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.form} · {item.stream}</SelectItem>)}</SelectContent></Select></div>
        <p className="text-xs leading-5 text-emerald-50/70">Teacher accounts can work only with classes and subjects assigned to them. Leadership can manage all school classes.</p>
      </div>
    </div>

    {!classId ? <EmptyState>Select a class to configure learning-area rubrics, define strands and capture learner evidence.</EmptyState> : null}
    {workspace.isLoading && classId ? <div className="grid place-items-center rounded-2xl border border-emerald-950/8 p-10"><Loader2 className="h-6 w-6 animate-spin text-[#0d4437]" /></div> : null}
    {workspace.error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{workspace.error.message}</p> : null}

    {classId ? <>
      <div className="grid gap-3 sm:grid-cols-3"><div className="rounded-2xl border border-emerald-950/8 bg-white/85 p-4 dark:border-white/8 dark:bg-[#172420]"><p className="text-xs text-slate-500">Configured rubrics</p><p className="mt-1 text-2xl font-semibold text-[#143b31] dark:text-emerald-50">{rubricRows.length}</p></div><div className="rounded-2xl border border-emerald-950/8 bg-white/85 p-4 dark:border-white/8 dark:bg-[#172420]"><p className="text-xs text-slate-500">Strands & outcomes</p><p className="mt-1 text-2xl font-semibold text-[#143b31] dark:text-emerald-50">{strandRows.length}</p></div><div className="rounded-2xl border border-emerald-950/8 bg-white/85 p-4 dark:border-white/8 dark:bg-[#172420]"><p className="text-xs text-slate-500">Evidence entries</p><p className="mt-1 text-2xl font-semibold text-[#143b31] dark:text-emerald-50">{evidenceRows.length}</p></div></div>

      <Card className="border-emerald-950/8 bg-white/85 dark:border-white/8 dark:bg-[#172420]">
        <CardHeader><CardTitle className="text-base text-[#143b31] dark:text-emerald-50">Class CBC progress dashboard</CardTitle><CardDescription>Performance-level distribution is calculated from all recorded observations for this class; a learner may contribute more than one observation.</CardDescription></CardHeader>
        <CardContent>
          {progressDashboard.isLoading ? <div className="rounded-xl bg-[#f4f7f5] p-5 text-sm text-slate-500 dark:bg-white/5">Calculating class progress…</div> : progressDashboard.error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{progressDashboard.error.message}</p> : progressDashboard.data ? (() => {
            const data = progressDashboard.data;
            const meetingOrExceeding = data.levels.meeting + data.levels.exceeding;
            const meetingOrExceedingShare = data.totalEvidence ? Math.round(meetingOrExceeding / data.totalEvidence * 100) : 0;
            return <>
              <div className="grid gap-3 sm:grid-cols-3"><div className="rounded-xl bg-[#f4f7f5] p-3 dark:bg-white/5"><p className="text-xs text-slate-500">Learners with evidence</p><p className="mt-1 text-xl font-semibold">{data.learnersAssessed}</p></div><div className="rounded-xl bg-[#f4f7f5] p-3 dark:bg-white/5"><p className="text-xs text-slate-500">Total evidence entries</p><p className="mt-1 text-xl font-semibold">{data.totalEvidence}</p></div><div className="rounded-xl bg-emerald-50 p-3 dark:bg-emerald-950/25"><p className="text-xs text-slate-500">Evidence at ME / EE</p><p className="mt-1 text-xl font-semibold text-emerald-800 dark:text-emerald-300">{meetingOrExceedingShare}%</p></div></div>
              <div className="mt-5 grid gap-5 lg:grid-cols-2"><section><p className="mb-3 text-sm font-semibold">Evidence by performance level</p><div className="space-y-3">{levelDetails.map(level => { const total = data.levels[level.value]; const share = data.totalEvidence ? Math.round(total / data.totalEvidence * 100) : 0; return <div key={level.value}><div className="mb-1 flex justify-between gap-2 text-xs"><span>{level.short} · {level.title}</span><span className="tabular-nums text-slate-500">{total} · {share}%</span></div><div className="h-2 overflow-hidden rounded-full bg-emerald-950/8 dark:bg-white/10"><div role="progressbar" aria-label={`${level.title} evidence`} aria-valuenow={share} className="h-full rounded-full bg-[#0d7660]" style={{ width: `${share}%` }} /></div></div>; })}</div></section>
                <section><p className="mb-3 text-sm font-semibold">Progress by strand</p>{data.strandSummaries.length ? <div className="space-y-2">{data.strandSummaries.slice(0, 6).map(strand => { const share = strand.total ? Math.round(strand.meetingOrExceeding / strand.total * 100) : 0; return <div key={strand.strandId} className="rounded-xl border border-emerald-950/7 p-3 dark:border-white/8"><div className="flex justify-between gap-2 text-sm"><span className="font-medium">{strand.strandName}</span><span className="text-xs text-slate-500">{share}% at ME / EE</span></div><div className="mt-2 h-1.5 overflow-hidden rounded-full bg-emerald-950/8 dark:bg-white/10"><div className="h-full rounded-full bg-[#0d7660]" style={{ width: `${share}%` }} /></div><p className="mt-1 text-[11px] text-slate-400">{strand.total} observation(s)</p></div>; })}</div> : <EmptyState>No learner evidence has been recorded for this class yet.</EmptyState>}</section>
              </div>
            </>;
          })() : null}
        </CardContent>
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card className="border-emerald-950/8 bg-white/85 dark:border-white/8 dark:bg-[#172420]">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base text-[#143b31] dark:text-emerald-50"><BookOpenCheck className="h-4 w-4 text-[#a8792c]" />Create a learning-area rubric</CardTitle><CardDescription>Configure all four performance-level descriptors for this class, subject, year and term.</CardDescription></CardHeader>
          <CardContent><form className="grid gap-3 sm:grid-cols-2" onSubmit={event => { event.preventDefault(); if (!classId || !rubricForm.subjectId || !rubricForm.academicYearId || !rubricForm.termId) return toast.error("Select a subject, academic year and term."); createRubric.mutate({ classId: Number(classId), subjectId: Number(rubricForm.subjectId), academicYearId: Number(rubricForm.academicYearId), termId: Number(rubricForm.termId), title: rubricForm.title, belowDescriptor: rubricForm.belowDescriptor, approachingDescriptor: rubricForm.approachingDescriptor, meetingDescriptor: rubricForm.meetingDescriptor, exceedingDescriptor: rubricForm.exceedingDescriptor }); }}>
            <div><Label>Learning area / rubric title</Label><Input className="mt-2 rounded-xl" required maxLength={160} value={rubricForm.title} onChange={event => setRubricForm({ ...rubricForm, title: event.target.value })} placeholder="e.g. Number concepts" /></div>
            <div><Label>Subject</Label><Select value={rubricForm.subjectId} onValueChange={value => setRubricForm({ ...rubricForm, subjectId: value })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder="Select subject" /></SelectTrigger><SelectContent>{subjects.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.name} · {item.code}</SelectItem>)}</SelectContent></Select></div>
            <div><Label>Academic year</Label><Select value={rubricForm.academicYearId} onValueChange={value => setRubricForm({ ...rubricForm, academicYearId: value, termId: "" })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder="Select year" /></SelectTrigger><SelectContent>{academicYears.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.name}</SelectItem>)}</SelectContent></Select></div>
            <div><Label>Term</Label><Select value={rubricForm.termId} onValueChange={value => setRubricForm({ ...rubricForm, termId: value })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder="Select term" /></SelectTrigger><SelectContent>{terms.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.name}</SelectItem>)}</SelectContent></Select></div>
            {levelDetails.map(level => <div key={level.value} className="sm:col-span-2"><Label>{level.short} · {level.title}</Label><Textarea className="mt-2 min-h-16 rounded-xl" required maxLength={1500} value={rubricForm[level.rubricKey]} onChange={event => setRubricForm({ ...rubricForm, [level.rubricKey]: event.target.value })} /></div>)}
            <Button type="submit" disabled={createRubric.isPending} className="rounded-xl bg-[#0d4437] text-white hover:bg-[#092f26] sm:col-span-2">{createRubric.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}Save rubric</Button>
          </form></CardContent>
        </Card>

        <div className="space-y-5">
          <Card className="border-emerald-950/8 bg-white/85 dark:border-white/8 dark:bg-[#172420]">
            <CardHeader><CardTitle className="flex items-center gap-2 text-base text-[#143b31] dark:text-emerald-50"><ClipboardList className="h-4 w-4 text-[#a8792c]" />Define strand & learning outcome</CardTitle><CardDescription>Add curriculum strands, optional sub-strands and observable outcomes under a class rubric.</CardDescription></CardHeader>
            <CardContent><form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (!strandForm.rubricId) return toast.error("Choose a rubric first."); createStrand.mutate({ rubricId: Number(strandForm.rubricId), strandName: strandForm.strandName, subStrandName: strandForm.subStrandName || undefined, learningOutcome: strandForm.learningOutcome }); }}>
              <Select value={strandForm.rubricId} onValueChange={value => setStrandForm({ ...strandForm, rubricId: value })}><SelectTrigger className="rounded-xl"><SelectValue placeholder="Choose learning-area rubric" /></SelectTrigger><SelectContent>{rubricRows.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.title} · {item.subjectName} · {item.academicYearName} {item.termName}</SelectItem>)}</SelectContent></Select>
              <div className="grid gap-3 sm:grid-cols-2"><div><Label>Strand</Label><Input className="mt-2 rounded-xl" required maxLength={160} value={strandForm.strandName} onChange={event => setStrandForm({ ...strandForm, strandName: event.target.value })} placeholder="e.g. Number" /></div><div><Label>Sub-strand <span className="text-slate-400">(optional)</span></Label><Input className="mt-2 rounded-xl" maxLength={160} value={strandForm.subStrandName} onChange={event => setStrandForm({ ...strandForm, subStrandName: event.target.value })} placeholder="e.g. Whole numbers" /></div></div>
              <div><Label>Specific learning outcome</Label><Textarea className="mt-2 min-h-20 rounded-xl" required maxLength={4000} value={strandForm.learningOutcome} onChange={event => setStrandForm({ ...strandForm, learningOutcome: event.target.value })} placeholder="Describe an observable skill or outcome…" /></div>
              <Button type="submit" variant="outline" disabled={!rubricRows.length || createStrand.isPending} className="rounded-xl border-[#0d4437]/25 text-[#0d4437] dark:text-emerald-200">{createStrand.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}Add strand</Button>
            </form></CardContent>
          </Card>

          <Card className="border-emerald-950/8 bg-white/85 dark:border-white/8 dark:bg-[#172420]">
            <CardHeader><CardTitle className="text-base text-[#143b31] dark:text-emerald-50">Record learner evidence</CardTitle><CardDescription>Choose a strand, assign a rubric level and record dated, specific evidence of learning.</CardDescription></CardHeader>
            <CardContent><form className="grid gap-3 sm:grid-cols-2" onSubmit={event => { event.preventDefault(); if (!evidenceForm.rubricId || !evidenceForm.strandId || !evidenceForm.studentId) return toast.error("Choose a rubric, strand and learner."); recordEvidence.mutate({ strandId: Number(evidenceForm.strandId), studentId: Number(evidenceForm.studentId), performanceLevel: evidenceForm.performanceLevel, assessmentDate: evidenceForm.assessmentDate, evidence: evidenceForm.evidence }); }}>
              <div className="sm:col-span-2"><Label>Learning-area rubric</Label><Select value={evidenceForm.rubricId} onValueChange={value => setEvidenceForm({ ...evidenceForm, rubricId: value, strandId: "", studentId: "" })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder="Select rubric" /></SelectTrigger><SelectContent>{rubricRows.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.title} · {item.subjectName}</SelectItem>)}</SelectContent></Select></div>
              <div><Label>Strand / outcome</Label><Select value={evidenceForm.strandId} onValueChange={value => setEvidenceForm({ ...evidenceForm, strandId: value })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder="Select strand" /></SelectTrigger><SelectContent>{strandOptions.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.strandName}{item.subStrandName ? ` · ${item.subStrandName}` : ""}</SelectItem>)}</SelectContent></Select></div>
              <div><Label>Learner</Label><Select value={evidenceForm.studentId} onValueChange={value => setEvidenceForm({ ...evidenceForm, studentId: value })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue placeholder={learners.isLoading ? "Loading learners…" : "Select learner"} /></SelectTrigger><SelectContent>{(learners.data ?? []).map(item => <SelectItem key={item.id} value={String(item.id)}>{item.firstName} {item.lastName} · {item.admissionNo}</SelectItem>)}</SelectContent></Select></div>
              <div><Label>Performance level</Label><Select value={evidenceForm.performanceLevel} onValueChange={value => setEvidenceForm({ ...evidenceForm, performanceLevel: value as PerformanceLevel })}><SelectTrigger className="mt-2 rounded-xl"><SelectValue /></SelectTrigger><SelectContent>{levelDetails.map(level => <SelectItem key={level.value} value={level.value}>{level.short} · {level.title}</SelectItem>)}</SelectContent></Select></div>
              <div><Label>Evidence date</Label><Input type="date" className="mt-2 rounded-xl" value={evidenceForm.assessmentDate} onChange={event => setEvidenceForm({ ...evidenceForm, assessmentDate: event.target.value })} required /></div>
              {selectedRubric && evidenceForm.performanceLevel ? <div className="sm:col-span-2 rounded-xl border border-emerald-950/8 bg-[#f4f7f5] p-3 text-xs leading-5 text-slate-600 dark:border-white/8 dark:bg-white/5 dark:text-slate-300">{selectedRubric[levelDetails.find(item => item.value === evidenceForm.performanceLevel)!.rubricKey]}</div> : null}
              <div className="sm:col-span-2"><Label>Evidence / teacher observation</Label><Textarea className="mt-2 min-h-24 rounded-xl" required maxLength={4000} value={evidenceForm.evidence} onChange={event => setEvidenceForm({ ...evidenceForm, evidence: event.target.value })} placeholder="Describe what the learner demonstrated, the task or context, and any next step…" /></div>
              <Button type="submit" disabled={!strandOptions.length || !learners.data?.length || recordEvidence.isPending} className="rounded-xl bg-[#0d4437] text-white hover:bg-[#092f26] sm:col-span-2">{recordEvidence.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-2 h-4 w-4" />}Save learner evidence</Button>
            </form></CardContent>
          </Card>
        </div>
      </div>

      <Card className="border-emerald-950/8 bg-white/85 dark:border-white/8 dark:bg-[#172420]">
        <CardHeader><CardTitle className="text-base text-[#143b31] dark:text-emerald-50">Rubrics, strands & progress</CardTitle><CardDescription>Review this class’s learning-area setup and the latest competency evidence entries.</CardDescription></CardHeader>
        <CardContent className="space-y-4">
          {rubricRows.length ? rubricRows.map(rubric => {
            const rubricStrands = strandRows.filter(strand => strand.rubricId === rubric.id);
            return <details key={rubric.id} className="rounded-2xl border border-emerald-950/8 p-4 dark:border-white/8"><summary className="cursor-pointer list-none"><div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center"><div><p className="text-sm font-semibold text-[#143b31] dark:text-emerald-50">{rubric.title} · {rubric.subjectName}</p><p className="mt-1 text-xs text-slate-500">{rubric.classForm} {rubric.classStream} · {rubric.academicYearName} · {rubric.termName}</p></div><span className="text-xs font-medium text-[#0d4437] dark:text-emerald-300">{rubricStrands.length} strand(s) · open rubric</span></div></summary><div className="mt-4 grid gap-2 sm:grid-cols-2">{levelDetails.map(level => <div key={level.value} className={`rounded-xl border p-3 ${level.tone}`}><p className="text-xs font-bold">{level.short} · {level.title}</p><p className="mt-1 text-xs leading-5">{rubric[level.rubricKey]}</p></div>)}</div><div className="mt-3 space-y-2">{rubricStrands.length ? rubricStrands.map(strand => <div key={strand.id} className="rounded-xl bg-[#f4f7f5] p-3 dark:bg-white/5"><p className="text-sm font-semibold">{strand.strandName}{strand.subStrandName ? ` · ${strand.subStrandName}` : ""}</p><p className="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">{strand.learningOutcome}</p></div>) : <EmptyState>No strands have been added to this rubric yet.</EmptyState>}</div></details>;
          }) : <EmptyState>No CBC rubrics are configured for this class. Start with the learning area and descriptors above.</EmptyState>}

          <div className="overflow-x-auto"><table className="w-full min-w-[680px] text-left text-sm"><thead className="text-[10px] uppercase tracking-[0.14em] text-slate-400"><tr><th className="px-2 py-3 font-semibold">Learner</th><th className="px-2 py-3 font-semibold">Learning area / strand</th><th className="px-2 py-3 font-semibold">Level</th><th className="px-2 py-3 font-semibold">Evidence</th><th className="px-2 py-3 font-semibold">Date</th></tr></thead><tbody>{observationsForClass.length ? observationsForClass.map(row => <tr key={row.id} className="border-t border-emerald-950/7 align-top dark:border-white/7"><td className="px-2 py-3 font-medium">{row.firstName} {row.lastName}<p className="font-mono text-[10px] text-slate-400">{row.admissionNo}</p></td><td className="px-2 py-3">{row.subjectName}<p className="text-xs text-slate-500">{row.rubricTitle} · {row.strandName}</p></td><td className="px-2 py-3"><LevelPill level={row.performanceLevel} /></td><td className="max-w-md whitespace-normal px-2 py-3 text-xs leading-5 text-slate-600 dark:text-slate-300">{row.evidence}</td><td className="whitespace-nowrap px-2 py-3 text-xs text-slate-500">{new Date(row.assessmentDate).toLocaleDateString()}</td></tr>) : <tr><td colSpan={5} className="px-2 py-10 text-center text-sm text-slate-400">No competency evidence recorded yet for this class.</td></tr>}</tbody></table></div>
        </CardContent>
      </Card>
    </> : null}
  </div>;
}
