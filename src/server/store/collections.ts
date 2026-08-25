/** Firestore collection names, in one place so a rename cannot drift. */
export const COLLECTIONS = {
  jobs: 'jobPostings',
  applications: 'applications',
  drafts: 'drafts',
  nudges: 'nudges',
  profiles: 'profiles',
  usage: 'usage',
  tasks: 'tasks',
} as const;
