import { SurveyCopyright } from "@/components/SurveyCopyright";

export function Privacy() {
  return <main className="max-w-2xl mx-auto px-6 py-12 space-y-6">
    <h1 className="text-xl font-semibold">Survey privacy notice</h1>
    <p>The church survey asks you to select an answer to each demographic question before continuing. You may choose “Prefer not to say” for gender, relationship status, and ethnic, cultural, or racial background. The free individual survey does not collect demographics.</p>
    <h2 className="text-lg font-semibold">How demographic answers are used</h2>
    <p>Answers help describe combined patterns in your church. Demographic categories with fewer than 10 respondents are withheld from new church reports, summaries, and administrative insights. Other results may also be withheld to prevent small groups being inferred. Missing and “Prefer not to say” answers are not comparison groups. Ethnic background selections may overlap, so their percentages can total more than 100%.</p>
    <p>Survey responses are processed to produce church reports. After the required reports are successfully saved and verified, raw responses are deleted; aggregate reports remain. Older saved reports may have been produced under earlier reporting rules. A minimum group size reduces identification risk but cannot guarantee that no one will recognize a pattern in a small community.</p>
    <h2 className="text-lg font-semibold">Regional question wording</h2>
    <p>A country header supplied by the hosting network is used transiently to choose the initial background wording. This feature does not store your raw IP address, detected country, or wording preset in responses, report data, or analytics. When the header is unavailable, international wording is used. This does not describe or change the hosting provider’s separate operational logs.</p>
    <h2 className="text-lg font-semibold">Churches with more than one campus</h2>
    <p>If your church has more than one campus, your answers are recorded with your campus. They are used in the overall church report and, where at least 30 people respond, in a campus report.</p>
    <h2 className="text-lg font-semibold">Churches that belong to a movement</h2>
    <p>If your church takes part with a movement, combined totals and counts of the general themes in written comments are added to the movement’s running total when your church closes its survey. The comments themselves are never added. The movement receives one overall report at the end of its cycle. It does not see individual answers, quoted comments or your church’s separate results. If the movement provides your church’s facilitator, that person sees your church’s reports and comments and agrees to keep them confidential. The running total is deleted after the movement report has been saved.</p>
    <h2 className="text-lg font-semibold">Your words and your personal report</h2>
    <p>Written comments may be included in a separate church comments report. Please avoid names or identifying details. Your personal report should be saved privately before you leave the survey. Independent surveys do not save your answers to the church database.</p>
    <p>These are descriptions of how the survey works, not a claim of legal compliance. Ask your church’s survey coordinator if you have questions before taking part.</p>
    <a className="inline-block underline" href="#/">Return to the survey home</a>
    <SurveyCopyright className="pt-6 text-left" />
  </main>;
}
