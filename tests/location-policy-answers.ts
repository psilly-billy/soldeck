/**
 * Resource Manager v1 `projects.getEffectiveOrgPolicy` for `constraints/gcp.resourceLocations`, as
 * Google answers it.
 */

/** No location policy applies (read live): `allValues: ALLOW`, and no etag. */
export const NO_LOCATION_POLICY = { constraint: 'constraints/gcp.resourceLocations', listPolicy: { allValues: 'ALLOW' } };

/** No policy at all on the constraint: Google may also leave out `listPolicy`. */
export const BARE_LOCATION_POLICY = { constraint: 'constraints/gcp.resourceLocations' };

/**
 * A policy that limits the project to EU locations: the Policy object of Resource Manager v1, with
 * its etag and update time, and the value group Google documents for this constraint.
 */
export const EU_ONLY_POLICY = {
  constraint: 'constraints/gcp.resourceLocations',
  etag: 'BwXpY0v2Lmk=',
  updateTime: '2026-11-02T09:14:31.209Z',
  listPolicy: { allowedValues: ['in:eu-locations'] },
};
