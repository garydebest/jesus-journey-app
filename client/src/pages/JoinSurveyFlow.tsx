import { useState, useEffect } from "react";
import { useRoute, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MOVEMENT_CODE_MESSAGE, isMovementCode } from "@shared/movements";
import { JJLogo } from "@/lib/logo";
import { MaturityQuestion } from "./MaturityQuestion";
import { ItemQuestion } from "./ItemQuestion";
import { ChangeQuestion } from "./ChangeQuestion";
import { DemographicQuestion } from "./DemographicQuestion";
import { isShortForm, surveyItemsFor, retainedAnswers } from "@shared/shortForm";
import { Report } from "./Report";
import { SurveyCopyright } from "@/components/SurveyCopyright";
import { DEMOGRAPHICS, MATURITY_OPTIONS_PRE, MATURITY_OPTIONS_POST } from "@shared/questions";
import { emptyState, type SurveyState } from "@/lib/surveyState";
import { apiRequest } from "@/lib/queryClient";
import { isParticipantDemoCode, PARTICIPANT_DEMO_META } from "@shared/participantDemo";
import { ETHNICITY_PRESETS, type EthnicityPreset } from "@shared/demographicPolicy";

type Screen =
  | "loading"
  | "not-found"
  | "full"
  | "intro"
  | "pre-maturity"
  | `item-${number}`
  | "post-maturity"
  | "change"
  | `demo-${number}`
  | "comment"
  | "submitting"
  | "done";

export function JoinSurveyFlow() {
  const [, params] = useRoute("/join/:code");
  const code = params?.code ?? "";
  const isDemo = isParticipantDemoCode(code);
  return (
    <>
      {isDemo && (
        <div className="sticky top-0 z-50 border-b border-primary/20 bg-background px-4 py-3 text-center text-sm" data-testid="participant-demo-banner">
          <span className="font-semibold text-primary">Participant demo.</span>{" "}
          Practice answers stay on this screen only and are never submitted or saved.
        </div>
      )}
      <JoinSurveyContent key={code} code={code} isDemo={isDemo} />
    </>
  );
}

function JoinSurveyContent({ code, isDemo }: { code: string; isDemo: boolean }) {
  const [, setLocation] = useLocation();

  const [screen, setScreen] = useState<Screen>(isDemo ? "intro" : "loading");
  const [state, setState] = useState<SurveyState>(emptyState());
  const [comment, setComment] = useState("");
  const [meta, setMeta] = useState<{ waveLabel: string; churchName: string; campusName?: string; movementName?: string } | null>(isDemo ? PARTICIPANT_DEMO_META : null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [ethnicityPreset, setEthnicityPreset] = useState<EthnicityPreset>("international");
  // Honour-system reminder shown once a valid church code is accepted, before the first question.
  const [onceReminderOpen, setOnceReminderOpen] = useState(true);
  const surveyItems = surveyItemsFor(state.preMaturity);
  const TOTAL_ITEM_STEPS = surveyItems.length;
  const TOTAL_STEPS = TOTAL_ITEM_STEPS + 3 + DEMOGRAPHICS.length;

  useEffect(() => {
    let cancelled = false;
    apiRequest("GET", "/api/survey-display").then(res => res.json()).then(data => {
      if (!cancelled && Object.hasOwn(ETHNICITY_PRESETS, data.ethnicityPreset)) setEthnicityPreset(data.ethnicityPreset);
    }).catch(() => { /* Safe international fallback; never block the survey. */ });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (isDemo) return;
    let cancelled = false;
    async function checkCode() {
      try {
        const res = await apiRequest("GET", `/api/join/${encodeURIComponent(code)}`);
        const json = await res.json();
        if (!cancelled) {
          setMeta({ waveLabel: json.waveLabel, churchName: json.churchName, campusName: json.campusName, movementName: json.movementName });
          setScreen("intro");
        }
      } catch (err: any) {
        if (!cancelled) setScreen(String(err?.message ?? "").includes("RESPONSE_LIMIT_REACHED") ? "full" : "not-found");
      }
    }
    if (code) checkCode();
    return () => {
      cancelled = true;
    };
  }, [code, isDemo]);

  function progressFor(s: Screen): number {
    const total = TOTAL_STEPS + 1; // + comment step
    if (s === "intro" || s === "loading" || s === "not-found" || s === "full") return 0;
    if (s === "pre-maturity") return (1 / total) * 100;
    if (s.startsWith("item-")) {
      const idx = Number(s.split("-")[1]);
      return ((2 + idx) / total) * 100;
    }
    if (s === "post-maturity") return ((2 + TOTAL_ITEM_STEPS) / total) * 100;
    if (s === "change") return ((3 + TOTAL_ITEM_STEPS) / total) * 100;
    if (s.startsWith("demo-")) {
      const idx = Number(s.split("-")[1]);
      return ((4 + TOTAL_ITEM_STEPS + idx) / total) * 100;
    }
    if (s === "comment") return ((4 + TOTAL_ITEM_STEPS + DEMOGRAPHICS.length) / total) * 100;
    return 100;
  }

  async function handleFinalSubmit() {
    if (isDemo) {
      // No network request, respondent row, response, or report is created.
      setState(emptyState());
      setComment("");
      setScreen("done");
      return;
    }
    setScreen("submitting");
    setSubmitError(null);
    try {
      const items: Record<string, number> = {};
      for (const item of surveyItems) {
        if (typeof state.items[item.code] === "number") items[item.code] = state.items[item.code];
      }
      await apiRequest("POST", "/api/responses", {
        joinCode: code,
        items,
        journeyPre: state.preMaturity,
        journeyPost: state.postMaturity,
        spiritualChange: state.change,
        demographics: {
          gender: state.demographics.gender as string | undefined,
          age: state.demographics.age as string | undefined,
          relationship: state.demographics.relationship as string | undefined,
          attendance: state.demographics.attendance as string | undefined,
          tenure: state.demographics.tenure as string | undefined,
          smallgroup: state.demographics.smallgroup as string | undefined,
          volunteer: state.demographics.volunteer as string | undefined,
          children: state.demographics.children as string[] | undefined,
          ethnicity: state.demographics.ethnicity as string[] | undefined,
        },
        comment: comment || undefined,
      });
      setScreen("done");
    } catch (err: any) {
      if (String(err?.message ?? "").includes("RESPONSE_LIMIT_REACHED")) {
        setScreen("full");
        return;
      }
      setSubmitError("We couldn't submit your response. Please try again.");
      setScreen("comment");
    }
  }

  if (screen === "loading") {
    return <div className="min-h-screen flex items-center justify-center bg-background text-sm text-muted-foreground">Loading survey...</div>;
  }

  if (screen === "not-found") {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 bg-background">
        <div className="max-w-md text-center space-y-4">
          <JJLogo className="h-12 w-20 mx-auto" />
          <h1 className="text-lg font-semibold">{isMovementCode(code) ? "That's a movement code" : "Survey not found"}</h1>
          <p className="text-sm text-muted-foreground">
            {isMovementCode(code) ? MOVEMENT_CODE_MESSAGE : <>We couldn't find an active survey for the code "{code}". Please double-check the code with your church, or
            it may have already closed.</>}
          </p>
          <Button variant="outline" onClick={() => setLocation("/")} data-testid="button-back-home">
            Back to home
          </Button>
        </div>
      </div>
    );
  }

  if (screen === "full") {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 bg-background">
        <div className="max-w-md text-center space-y-4">
          <JJLogo className="h-12 w-20 mx-auto" />
          <h1 className="text-lg font-semibold" data-testid="text-survey-full">This survey is full</h1>
          <p className="text-sm text-muted-foreground">
            This survey has reached its maximum number of responses, so it can't accept more
            responses. Thank you for your willingness to take part. Please let your church's survey coordinator know.
          </p>
          <Button variant="outline" onClick={() => setLocation("/")} data-testid="button-full-home">
            Back to home
          </Button>
        </div>
      </div>
    );
  }

  if (screen === "intro") {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-12 bg-background">
        <div className="max-w-xl w-full text-center space-y-6">
          <div className="flex justify-center"><JJLogo className="h-16 w-16" /></div>
          <h1 className="text-xl font-semibold tracking-tight" data-testid="text-join-title">
            {meta?.campusName ? `${meta.churchName}, ${meta.campusName}` : `${meta?.churchName} — ${meta?.waveLabel}`}
          </h1>
          {meta?.campusName && <p className="text-sm text-muted-foreground" data-testid="text-campus-check">
            Not your campus? <button type="button" className="underline underline-offset-4" onClick={() => setLocation("/")}>Go back</button> and enter the code for the campus you attend most often.
          </p>}
          <p className="text-sm text-muted-foreground leading-relaxed">
            {isDemo ? (
              <>Try the same questions and screens that people see when taking their church's survey.
              This is a practice walkthrough, not an active church survey. No answers or comments
              are sent to the church, and Grace's sample results will not change.</>
            ) : (<>This survey gives you and your church a picture of where your community is on its spiritual journey.
            No name is requested. Your survey answers are combined for reporting to church leadership.
            Optional written comments may appear separately, so please avoid identifying details.</>)}
          </p>
          {meta?.movementName && <p className="text-sm text-muted-foreground leading-relaxed" data-testid="text-movement-notice">
            Your church is taking part with {meta.movementName}. Combined totals from your church, and general themes from written comments, will also be included in the movement's overall report. Your church will not be named in the results, and no comments will be quoted.
          </p>}
          {meta?.campusName && <p className="text-sm text-muted-foreground leading-relaxed">
            Your answers will be combined with others from your campus and from the whole church. Written comments may
            appear in the comments reports read by campus and senior leaders.
          </p>}
          <p className="text-sm text-muted-foreground leading-relaxed">
            Takes about 10-15 minutes.
          </p>
          <p className="text-sm text-muted-foreground">Demographic questions require a selection; sensitive questions include “Prefer not to say”. <a className="underline" href="#/privacy" target="_blank" rel="noopener noreferrer">Read the survey privacy notice</a>.</p>
          <div className="pt-2">
            <Button size="lg" onClick={() => setScreen("pre-maturity")} data-testid="button-start-join-survey">
              Begin the survey
            </Button>
          </div>
          <SurveyCopyright className="pt-4" />
        </div>
        <Dialog open={onceReminderOpen} onOpenChange={setOnceReminderOpen}>
          <DialogContent className="max-w-lg" data-testid="dialog-once-reminder">
            <DialogHeader>
              <DialogTitle>Before you begin</DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-3 text-sm leading-relaxed">
                  <p>{meta?.campusName
                    ? "Please complete the survey only once, even if you attend more than one campus. Use the code for the campus you attend most often."
                    : "Please complete your church's survey only once so that each person is counted once in the church's results."}</p>
                  <p>If you'd like to explore the questions first, take the individual survey without a church code, then return here when you're ready to submit your church response.</p>
                </div>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="flex-wrap gap-2 sm:gap-2 sm:space-x-0">
              <Button
                variant="outline"
                onClick={() => {
                  window.open(`${window.location.pathname}#/survey`, "_blank", "noopener,noreferrer");
                  setOnceReminderOpen(false);
                }}
                data-testid="button-try-individual-first"
              >
                Try the individual survey first
              </Button>
              <Button onClick={() => setOnceReminderOpen(false)} data-testid="button-continue-church-survey">
                Continue to church survey
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  if (screen === "pre-maturity") {
    return (
      <MaturityQuestion
        title="Which of the following statements best describes where you are now in your faith journey with Jesus?"
        options={MATURITY_OPTIONS_PRE}
        value={state.preMaturity}
        onChange={(v) => setState((s) => ({ ...s, preMaturity: v, items: retainedAnswers(s.items, v) }))}
        onNext={() => setScreen("item-0")}
        progress={progressFor(screen)}
        testIdPrefix="pre-maturity"
      />
    );
  }

  if (screen.startsWith("item-")) {
    const idx = Number(screen.split("-")[1]);
    const item = surveyItems[idx];
    return (
      <ItemQuestion
        key={item.code}
        code={item.code}
        text={item.text}
        value={state.items[item.code]}
        onChange={(v) => setState((s) => ({ ...s, items: { ...s.items, [item.code]: v } }))}
        onNext={() => {
          if (idx + 1 < surveyItems.length) setScreen(`item-${idx + 1}`);
          else setScreen("post-maturity");
        }}
        onBack={() => {
          if (idx === 0) setScreen("pre-maturity");
          else setScreen(`item-${idx - 1}`);
        }}
        progress={progressFor(screen)}
        itemNumber={idx + 1}
        totalItems={surveyItems.length}
      />
    );
  }

  if (screen === "post-maturity") {
    return (
      <MaturityQuestion
        title="After answering the above questions, how would you now describe where you are in your faith journey toward Jesus?"
        options={MATURITY_OPTIONS_POST}
        value={state.postMaturity}
        onChange={(v) => setState((s) => ({ ...s, postMaturity: v }))}
        onNext={() => setScreen("change")}
        onBack={() => setScreen(`item-${surveyItems.length - 1}`)}
        showBack
        progress={progressFor(screen)}
        testIdPrefix="post-maturity"
      />
    );
  }

  if (screen === "change") {
    return (
      <ChangeQuestion
        value={state.change}
        onChange={(v) => setState((s) => ({ ...s, change: v }))}
        onNext={() => setScreen("demo-0")}
        onBack={() => setScreen("post-maturity")}
        progress={progressFor(screen)}
      />
    );
  }

  if (screen.startsWith("demo-")) {
    const idx = Number(screen.split("-")[1]);
    const baseDemo = DEMOGRAPHICS[idx];
    const demo = baseDemo.id === "ethnicity" ? { ...baseDemo, options: ETHNICITY_PRESETS[ethnicityPreset] } : baseDemo;
    return (
      <DemographicQuestion
        key={demo.id}
        demo={demo}
        value={state.demographics[demo.id]}
        onChange={(v) => setState((s) => ({ ...s, demographics: { ...s.demographics, [demo.id]: v } }))}
        onNext={() => {
          if (idx + 1 < DEMOGRAPHICS.length) setScreen(`demo-${idx + 1}`);
          else setScreen("comment");
        }}
        onBack={() => {
          if (idx === 0) setScreen("change");
          else setScreen(`demo-${idx - 1}`);
        }}
        progress={progressFor(screen)}
        showIntroNote={idx === 0}
      />
    );
  }

  if (screen === "comment" || screen === "submitting") {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-12 bg-background">
        <div className="max-w-xl w-full space-y-6">
          <h2 className="text-lg font-semibold leading-snug" data-testid="text-comment-question">
            Any comments you'd like to share with your church leadership? (optional, kept confidential)
          </h2>
          <Textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Your thoughts..."
            rows={5}
            data-testid="input-comment"
          />
          {submitError && <p className="text-sm text-destructive" data-testid="text-submit-error">{submitError}</p>}
          <div className="flex justify-between">
            <Button variant="outline" onClick={() => setScreen(`demo-${DEMOGRAPHICS.length - 1}`)} disabled={screen === "submitting"}>
              Back
            </Button>
            <Button onClick={handleFinalSubmit} disabled={screen === "submitting"} data-testid="button-submit-survey">
              {screen === "submitting" ? "Submitting..." : isDemo ? "Finish demo" : "Submit my response"}
            </Button>
          </div>
          <SurveyCopyright className="pt-4" />
        </div>
      </div>
    );
  }

  if (!isDemo) {
    return <><div className="border-b bg-primary/5 px-4 py-3 text-center text-sm print:hidden" data-testid="group-report-confirmation">
      Your response has been submitted to {meta?.churchName}{meta?.campusName ? `, ${meta.campusName}` : ""}. Print or save your private report before leaving this page.
    </div><Report items={state.items} preMaturity={state.preMaturity}
      postMaturity={state.postMaturity} change={state.change}
      onRestart={() => { setState(emptyState()); setComment(""); setLocation("/"); }} /></>;
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-12 bg-background">
      <div className="max-w-xl w-full text-center space-y-6">
        <div className="flex justify-center"><JJLogo className="h-16 w-16" /></div>
        <h1 className="text-xl font-semibold tracking-tight" data-testid="text-thank-you">{isDemo ? "Demo complete" : "Thank you"}</h1>
        <p className="text-sm text-muted-foreground leading-relaxed">
          {isDemo ? (
            <>You've reached the end of the church participant survey. Your practice answers and comments
            have been discarded, nothing was submitted, and Grace's sample results are unchanged.</>
          ) : (<>Your response has been recorded anonymously as part of {meta?.churchName}'s {meta?.waveLabel}. Your church
          will receive a combined, aggregate report once the survey closes — individual answers are never shared.</>)}
        </p>
        {isDemo && (
          <div className="flex flex-wrap justify-center gap-3">
            <Button onClick={() => setScreen("intro")} data-testid="button-restart-demo">Try the demo again</Button>
            <Button variant="outline" onClick={() => setLocation("/")} data-testid="button-demo-home">Back to home</Button>
          </div>
        )}
        <SurveyCopyright className="pt-4" />
      </div>
    </div>
  );
}
