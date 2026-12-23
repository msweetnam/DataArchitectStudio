const on = "The app keeps a few values per field to show in Sources and suggest links.";
const off = "The app keeps no sample values.";
const privacy = "Samples are never sent to AI.";

export const sampleTooltip = `On: ${on} Off: ${off} ${privacy}`;
export const clearSamplesQuestion = `Turn off sample values?\n\n${on} ${privacy}\n\nTurning this off clears this model’s saved samples and keeps no new ones.`;
export function sampleStatus(keep: boolean) {
  return `${keep ? on : off} ${privacy}`;
}
