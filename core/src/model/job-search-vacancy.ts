/** Shared retained-data contract. No import, polling, model call or credential is implied by reading it. */
export interface JobVacancyRef {
  sourceId: string;
  accountId: string;
  id: string;
  version: string;
}
export interface JobAnalysisVacancy {
  reference: JobVacancyRef;
  title: string;
  text: string;
  company: string;
  location: string;
  employment: string;
}
