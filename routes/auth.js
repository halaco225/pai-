const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const db = require('../services/db');

// The password everyone starts on: welcome1@. It is the fallback, not the
// stored value — once a user sets or is reset to a password, user_credentials
// holds the hash and this constant is no longer consulted for them.
const DEFAULT_PASSWORD = 'welcome1@';
const DEFAULT_PASSWORD_HASH = '$2a$10$CMS4xDFNmb2.SavfTs2FHufXBO1LjX5Z4YtUWH.t8EWdZ6aHLTPuG';

// ── Org hierarchy (from Master Alignment P10 REV 092926) ───────────────────
// scope: { type, ac_name?, area?, region_coach?, rc_name?, area_coaches?, vp_name?, region_coaches? }
// admin:      may reset anyone's password.
// no_tracker: everything except the Tracker module, which shows "Request access".
// must_change: forced to pick a new password before the first page loads.
const USER_ROSTER = [
  // ── VPs ──────────────────────────────────────────────────────────────────
  { username: 'mhester', email: 'mhester@ayvazpizza.com', name: 'Matt Hester', role: 'vp',
    scope: { type: 'vp', vp_name: 'Matt Hester',
      region_coaches: ['Harold Lacoste', 'Lori Schwartz', 'Preston Arnwine'] } },
  { username: 'tkrumwiede', email: 'tkrumwiede@ayvazpizza.com', name: 'Tracy Krumwiede', role: 'vp',
    scope: { type: 'vp', vp_name: 'Tracy Krumwiede',
      region_coaches: ['Jerry Warren', 'Jose Lozano Sr.', 'Papa Diack', 'Terrance Spillane', 'Theresa McDaniel'] } },

  // ── RDOs (Region Coaches) ─────────────────────────────────────────────────
  { username: 'hlacoste', email: 'hlacoste@ayvazpizza.com', name: 'Harold Lacoste', role: 'rdo',
    admin: true,
    scope: { type: 'rdo', rc_name: 'Harold Lacoste', vp: 'Matt Hester',
      area_coaches: ['Darian Spikes','Ebony Simmons','Jadon McNeil','Jorge Garcia','Marc Gannon','Michelle Meehan'] } },
  // Same region scope as Harold Lacoste — see, and may reset, everything he can.
  { username: 'jbuhler', email: 'jbuhler@ayvazpizza.com', name: 'Jillian Buhler', role: 'rdo',
    admin: true, must_change: true,
    scope: { type: 'rdo', rc_name: 'Harold Lacoste', vp: 'Matt Hester',
      area_coaches: ['Darian Spikes','Ebony Simmons','Jadon McNeil','Jorge Garcia','Marc Gannon','Michelle Meehan'] } },
  // Same view, minus Tracker.
  { username: 'kreyes', email: 'kreyes@ayvazpizza.com', name: 'Krystina Reyes', role: 'rdo',
    no_tracker: true, must_change: true,
    scope: { type: 'rdo', rc_name: 'Harold Lacoste', vp: 'Matt Hester',
      area_coaches: ['Darian Spikes','Ebony Simmons','Jadon McNeil','Jorge Garcia','Marc Gannon','Michelle Meehan'] } },
  // Same region scope as Harold Lacoste, on the same terms as Jillian Buhler.
  { username: 'cdoescher', email: 'cdoescher@ayvazpizza.com', name: 'Chad Doescher', role: 'rdo',
    admin: true, must_change: true,
    scope: { type: 'rdo', rc_name: 'Harold Lacoste', vp: 'Matt Hester',
      area_coaches: ['Darian Spikes','Ebony Simmons','Jadon McNeil','Jorge Garcia','Marc Gannon','Michelle Meehan'] } },
  { username: 'parnwine', email: 'parnwine@ayvazpizza.com', name: 'Preston Arnwine', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Preston Arnwine', vp: 'Matt Hester',
      area_coaches: ['Emmanuel Boateng','Erin Pizzo','Jason McNeal','Russell Kowalczyk','Stepfen White'] } },
  { username: 'tspillane', email: 'tspillane@ayvazpizza.com', name: 'Terrance Spillane', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Terrance Spillane', vp: 'Tracy Krumwiede',
      area_coaches: ['Brenda Marta','Constance Miranda','Eric Harstine','Javier Martinez','Kevin Dunn','Max Losey','Oscar Gutierrez','Tami Elliott-Baker'] } },
  { username: 'jwarren', email: 'jwarren@ayvazpizza.com', name: 'Jerry Warren', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Jerry Warren', vp: 'Tracy Krumwiede',
      area_coaches: ['Alpha Garza','Amanda Spikes','Imran Awan (Kiosks-Express)','Larry (Steve) Battenfield','Thomas Cobb'] } },
  { username: 'jlozano', email: 'jlozano@ayvazpizza.com', name: 'Jose Lozano Sr.', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Jose Lozano Sr.', vp: 'Tracy Krumwiede',
      area_coaches: ['Joel Salinas','Jose Flores','Lee Duran','Maria Avila','Michelle Cavazos','Lonie Johnson Jr','Roberto Sanchez','Ruben Gonzalez'] } },
  { username: 'pdiack', email: 'pdiack@ayvazpizza.com', name: 'Papa Diack', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Papa Diack', vp: 'Tracy Krumwiede',
      area_coaches: ['Jeffrey Washburn','Maria Delgado-Perez','Rachel Hightower','Ravin Lott','Reginald Brown','Robert Thomas','Shayda Willison'] } },
  { username: 'tmcdaniel', email: 'tmcdaniel@ayvazpizza.com', name: 'Theresa McDaniel', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Theresa McDaniel', vp: 'Tracy Krumwiede',
      area_coaches: ['Bahram Kaman','Brian Marzan','Cesar Robles','Donna Dittmar','Freddy (Antonio) Sandoval','Jesse Luna','Kyle Smith','Luigi Andinolfi'] } },
  { username: 'lschwartz', email: 'lschwartz@ayvazpizza.com', name: 'Lori Schwartz', role: 'rdo',
    scope: { type: 'rdo', rc_name: 'Lori Schwartz', vp: 'Matt Hester',
      area_coaches: ['Debbra Selvig','Derek King','Scott Fiksdal','Szymon Lubas','Va Vang'] } },

  // ── Area Coaches ──────────────────────────────────────────────────────────
  // Harold Lacoste's region
  { username: 'dspikes',    email: 'dspikes@ayvazpizza.com',    name: 'Darian Spikes',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Darian Spikes',    area: 'Area 2011', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  { username: 'esimmons',   email: 'esimmons@ayvazpizza.com',   name: 'Ebony Simmons',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Ebony Simmons',    area: 'Area 2016', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  { username: 'jmcneil',    email: 'jmcneil@ayvazpizza.com',    name: 'Jadon McNeil',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jadon McNeil',     area: 'Area 2022', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  { username: 'jgarcia',    email: 'jgarcia@ayvazpizza.com',    name: 'Jorge Garcia',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jorge Garcia',     area: 'Area 2000', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  { username: 'mgannon',    email: 'mgannon@ayvazpizza.com',    name: 'Marc Gannon',      role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Marc Gannon',      area: 'Area 2015', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  { username: 'mmeehan',    email: 'mmeehan@ayvazpizza.com',    name: 'Michelle Meehan',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Michelle Meehan',  area: 'Area 2034', region_coach: 'Harold Lacoste',   vp: 'Matt Hester' } },
  // Preston Arnwine's region
  { username: 'eboateng',   email: 'eboateng@ayvazpizza.com',   name: 'Emmanuel Boateng', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Emmanuel Boateng', area: 'Area 2017', region_coach: 'Preston Arnwine',  vp: 'Matt Hester' } },
  { username: 'epizzo',     email: 'epizzo@ayvazpizza.com',     name: 'Erin Pizzo',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Erin Pizzo',       area: 'Area 2004', region_coach: 'Preston Arnwine',  vp: 'Matt Hester' } },
  { username: 'jmcneal',    email: 'jmcneal@ayvazpizza.com',    name: 'Jason McNeal',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jason McNeal',     area: 'Area 2009', region_coach: 'Preston Arnwine',  vp: 'Matt Hester' } },
  { username: 'rkowalczyk', email: 'rkowalczyk@ayvazpizza.com', name: 'Russell Kowalczyk',role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Russell Kowalczyk',area: 'Area 2048', region_coach: 'Preston Arnwine',  vp: 'Matt Hester' } },
  { username: 'swhite',     email: 'swhite@ayvazpizza.com',     name: 'Stepfen White',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Stepfen White',    area: 'Area 2041', region_coach: 'Preston Arnwine',  vp: 'Matt Hester' } },
  // Terrance Spillane's region
  { username: 'bmarta',     email: 'bmarta@ayvazpizza.com',     name: 'Brenda Marta',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Brenda Marta',     area: 'Area 2002', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'cmiranda',   email: 'cmiranda@ayvazpizza.com',   name: 'Constance Miranda',role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Constance Miranda',area: 'Area 2010', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'eharstine',  email: 'eharstine@ayvazpizza.com',  name: 'Eric Harstine',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Eric Harstine',    area: 'Area 2033', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'jmartinez',  email: 'jmartinez@ayvazpizza.com',  name: 'Javier Martinez',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Javier Martinez',  area: 'Area 2024', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'kdunn',      email: 'kdunn@ayvazpizza.com',      name: 'Kevin Dunn',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Kevin Dunn',       area: 'Area 2055', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'mlosey',     email: 'mlosey@ayvazpizza.com',     name: 'Max Losey',        role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Max Losey',        area: 'Area 2039', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'ogutierrez', email: 'ogutierrez@ayvazpizza.com', name: 'Oscar Gutierrez',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Oscar Gutierrez',  area: 'Area 2043', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  { username: 'tbaker',     email: 'tbaker@ayvazpizza.com',     name: 'Tami Elliott-Baker',role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Tami Elliott-Baker',area:'Area 2008', region_coach: 'Terrance Spillane',vp: 'Tracy Krumwiede' } },
  // Jerry Warren's region
  { username: 'agarza',     email: 'agarza@ayvazpizza.com',     name: 'Alpha Garza',      role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Alpha Garza',      area: 'Area 2042', region_coach: 'Jerry Warren',     vp: 'Tracy Krumwiede' } },
  { username: 'aspikes',    email: 'aspikes@ayvazpizza.com',    name: 'Amanda Spikes',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Amanda Spikes',    area: 'Area 2001', region_coach: 'Jerry Warren',     vp: 'Tracy Krumwiede' } },
  { username: 'imranaway',  email: 'imranaway@gulshaninc.com',  name: 'Imran Awan (Kiosks-Express)', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Imran Awan (Kiosks-Express)', area: 'Area 2100', region_coach: 'Jerry Warren', vp: 'Tracy Krumwiede' } },
  { username: 'sbattenfield',email:'sbattenfield@ayvazpizza.com',name:'Larry (Steve) Battenfield',role:'area_coach',
    scope: { type: 'area_coach', ac_name: 'Larry (Steve) Battenfield', area: 'Area 2050', region_coach: 'Jerry Warren', vp: 'Tracy Krumwiede' } },
  { username: 'tcobb',      email: 'tcobb@ayvazpizza.com',      name: 'Thomas Cobb',      role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Thomas Cobb',      area: 'Area 2030', region_coach: 'Jerry Warren',     vp: 'Tracy Krumwiede' } },
  // Jose Lozano's region
  { username: 'ljohnson',   email: 'ljohnson@ayvazpizza.com',   name: 'Lonie Johnson Jr', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Lonie Johnson Jr', area: 'Area 2021', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'jsalinas',   email: 'jsalinas@ayvazpizza.com',   name: 'Joel Salinas',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Joel Salinas',     area: 'Area 2019', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'jflores',    email: 'jflores@ayvazpizza.com',    name: 'Jose Flores',      role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jose Flores',      area: 'Area 2027', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'lduran',     email: 'lduran@ayvazpizza.com',     name: 'Lee Duran',        role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Lee Duran',        area: 'Area 2035', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'mavila',     email: 'mavila@ayvazpizza.com',     name: 'Maria Avila',      role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Maria Avila',      area: 'Area 2038', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'mcavazos',   email: 'mcavazos@ayvazpizza.com',   name: 'Michelle Cavazos', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Michelle Cavazos', area: 'Area 2040', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'rsanchez',   email: 'rsanchez@ayvazpizza.com',   name: 'Roberto Sanchez',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Roberto Sanchez',  area: 'Area 2029', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  { username: 'rgonzalez',  email: 'rgonzalez@ayvazpizza.com',  name: 'Ruben Gonzalez',   role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Ruben Gonzalez',   area: 'Area 2047', region_coach: 'Jose Lozano Sr.',  vp: 'Tracy Krumwiede' } },
  // Papa Diack's region
  { username: 'jwashburn',  email: 'jwashburn@ayvazpizza.com',  name: 'Jeffrey Washburn', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jeffrey Washburn', area: 'Area 2054', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  { username: 'mperez',     email: 'mperez@ayvazpizza.com',     name: 'Maria Delgado-Perez',role:'area_coach',
    scope: { type: 'area_coach', ac_name: 'Maria Delgado-Perez',area:'Area 2006',region_coach:'Papa Diack',         vp: 'Tracy Krumwiede' } },
  { username: 'rhightower', email: 'rhightower@ayvazpizza.com', name: 'Rachel Hightower', role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Rachel Hightower', area: 'Area 2045', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  { username: 'rlott',      email: 'rlott@ayvazpizza.com',      name: 'Ravin Lott',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Ravin Lott',       area: 'Area 2051', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  { username: 'rbrown',     email: 'rbrown@ayvazpizza.com',     name: 'Reginald Brown',   role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Reginald Brown',   area: 'Area 2046', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  { username: 'rthomas',    email: 'rthomas@ayvazpizza.com',    name: 'Robert Thomas',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Robert Thomas',    area: 'Area 2037', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  { username: 'swillison',  email: 'swillison@ayvazpizza.com',  name: 'Shayda Willison',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Shayda Willison',  area: 'Area 2059', region_coach: 'Papa Diack',       vp: 'Tracy Krumwiede' } },
  // Theresa McDaniel's region
  { username: 'bkaman',     email: 'bkaman@ayvazpizza.com',     name: 'Bahram Kaman',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Bahram Kaman',     area: 'Area 2025', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'bmarzan',    email: 'bmarzan@ayvazpizza.com',    name: 'Brian Marzan',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Brian Marzan',     area: 'Area 2032', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'crobles',    email: 'crobles@ayvazpizza.com',    name: 'Cesar Robles',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Cesar Robles',     area: 'Area 2007', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'ddittmar',   email: 'ddittmar@ayvazpizza.com',   name: 'Donna Dittmar',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Donna Dittmar',    area: 'Area 2014', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'fsandoval',  email: 'fsandoval@ayvazpizza.com',  name: 'Freddy (Antonio) Sandoval',role:'area_coach',
    scope: { type: 'area_coach', ac_name: 'Freddy (Antonio) Sandoval',area:'Area 2031',region_coach:'Theresa McDaniel',vp:'Tracy Krumwiede' } },
  { username: 'jluna',      email: 'jluna@ayvazpizza.com',      name: 'Jesse Luna',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Jesse Luna',       area: 'Area 2028', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'kylesmith',  email: 'kylesmith@ayvazpizza.com',  name: 'Kyle Smith',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Kyle Smith',       area: 'Area 2056', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  { username: 'landinolfi', email: 'landinolfi@ayvazpizza.com', name: 'Luigi Andinolfi',  role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Luigi Andinolfi',  area: 'Area 2036', region_coach: 'Theresa McDaniel', vp: 'Tracy Krumwiede' } },
  // Lori Schwartz's region (Chad Magner)
  { username: 'dselvig',    email: 'dselvig@ayvazpizza.com',    name: 'Debbra Selvig',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Debbra Selvig',    area: 'Area 2013', region_coach: 'Lori Schwartz',    vp: 'Matt Hester' } },
  { username: 'dking',      email: 'dking@ayvazpizza.com',      name: 'Derek King',       role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Derek King',       area: 'Area 2057', region_coach: 'Lori Schwartz',    vp: 'Matt Hester' } },
  { username: 'sfiksdal',   email: 'sfiksdal@ayvazpizza.com',   name: 'Scott Fiksdal',    role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Scott Fiksdal',    area: 'Area 2049', region_coach: 'Lori Schwartz',    vp: 'Matt Hester' } },
  { username: 'slubas',     email: 'slubas@ayvazpizza.com',     name: 'Szymon Lubas',     role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Szymon Lubas',     area: 'Area 2044', region_coach: 'Lori Schwartz',    vp: 'Matt Hester' } },
  { username: 'vvang',      email: 'vvang@ayvazpizza.com',      name: 'Va Vang',          role: 'area_coach',
    scope: { type: 'area_coach', ac_name: 'Va Vang',          area: 'Area 2012', region_coach: 'Lori Schwartz',    vp: 'Matt Hester' } },
];

const USER_MAP = new Map();
USER_ROSTER.forEach((u, idx) => {
  const user = { id: idx + 1, ...u };
  USER_MAP.set(u.username.toLowerCase(), user);
  USER_MAP.set(u.email.toLowerCase(), user);
});

// What the rest of the app sees on req.session.user.
function sessionUser(user, mustChange) {
  return {
    id: user.id, name: user.name, email: user.email,
    username: user.username, role: user.role, scope: user.scope,
    admin: !!user.admin,
    tracker: !user.no_tracker,
    must_change: !!mustChange
  };
}

// A user with no credentials row has never set a password: the shared default
// still works, and whether they are forced to change it is the roster's call.
async function credentialsFor(user) {
  let row = null;
  try { row = await db.getCredential(user.username); }
  catch (e) { console.error('[auth] credential lookup failed:', e.message); }
  return row
    ? { hash: row.password_hash, mustChange: row.must_change }
    : { hash: DEFAULT_PASSWORD_HASH, mustChange: !!user.must_change };
}

router.post('/login', async (req, res) => {
  const identifier = (req.body.email || req.body.username || '').trim().toLowerCase();
  const { password } = req.body;
  if (!identifier || !password) {
    return res.status(400).json({ error: 'Username/email and password required.' });
  }
  const user = USER_MAP.get(identifier);
  if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

  const cred  = await credentialsFor(user);
  const valid = await bcrypt.compare(password, cred.hash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

  req.session.user = sessionUser(user, cred.mustChange);
  return res.json({
    success: true,
    mustChangePassword: cred.mustChange,
    user: req.session.user
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: 'Logout failed.' });
    res.clearCookie('connect.sid');
    res.json({ success: true });
  });
});

router.get('/me', (req, res) => {
  if (!req.session.user) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true, user: req.session.user });
});

// ── Changing your own password ───────────────────────────────────────────────
//
// Reachable while must_change is set — it is the one thing a user in that
// state is allowed to do.

function passwordProblem(pw) {
  if (!pw || pw.length < 8) return 'New password must be at least 8 characters.';
  if (pw === DEFAULT_PASSWORD) return 'Pick a password that is not the starting one.';
  return null;
}

router.post('/change-password', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  const { currentPassword, newPassword } = req.body || {};

  const problem = passwordProblem(newPassword);
  if (problem) return res.status(400).json({ error: problem });

  const user = USER_MAP.get(req.session.user.username.toLowerCase());
  if (!user) return res.status(401).json({ error: 'Unknown account.' });

  // A forced first change does not ask for the old password again: the login
  // that created this session proved it seconds ago, and asking twice is how
  // someone gets locked out of their own account on day one — the browser
  // autofills a stale saved password into a field nobody can read back.
  // A voluntary change still has to prove it, since that session may be old.
  if (!req.session.user.must_change) {
    const cred = await credentialsFor(user);
    if (!await bcrypt.compare(currentPassword || '', cred.hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
  }

  try {
    await db.setCredential(user.username, await bcrypt.hash(newPassword, 10), false, user.username);
  } catch (e) {
    console.error('[auth] change-password failed:', e.message);
    return res.status(503).json({ error: 'Passwords cannot be saved right now. Tell Harold.' });
  }

  req.session.user.must_change = false;
  res.json({ success: true });
});

// ── Admin: reset anyone ──────────────────────────────────────────────────────

function requireAdmin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  if (!req.session.user.admin) return res.status(403).json({ error: 'Forbidden.' });
  next();
}

router.get('/users', requireAdmin, async (req, res) => {
  const rows = await db.listCredentials();
  const byName = new Map(rows.map(r => [r.username, r]));
  res.json({
    users: USER_ROSTER.map(u => {
      const r = byName.get(u.username) || null;
      return {
        username: u.username, name: u.name, email: u.email, role: u.role,
        admin: !!u.admin, tracker: !u.no_tracker,
        // No row means they are still on the starting password.
        onDefaultPassword: !r,
        mustChange: r ? r.must_change : !!u.must_change,
        updatedAt: r ? r.updated_at : null,
        updatedBy: r ? r.updated_by : null
      };
    })
  });
});

// Reset to the shared starting password and force a change at next sign-in.
// An explicit newPassword is honoured so Harold can hand someone a one-off.
router.post('/reset-password', requireAdmin, async (req, res) => {
  const target = String(req.body?.username || '').trim().toLowerCase();
  const user = USER_MAP.get(target);
  if (!user) return res.status(404).json({ error: 'No such user.' });

  const pw = req.body?.newPassword;
  if (pw) {
    const problem = passwordProblem(pw);
    if (problem) return res.status(400).json({ error: problem });
  }

  try {
    const hash = pw ? await bcrypt.hash(pw, 10) : DEFAULT_PASSWORD_HASH;
    await db.setCredential(user.username, hash, true, req.session.user.username);
  } catch (e) {
    console.error('[auth] reset-password failed:', e.message);
    return res.status(503).json({ error: 'Passwords cannot be saved right now.' });
  }

  res.json({ success: true, username: user.username, password: pw ? undefined : DEFAULT_PASSWORD });
});

module.exports = router;

// Export USER_ROSTER for Intel module cache generation
module.exports.USER_ROSTER = USER_ROSTER;
module.exports.DEFAULT_PASSWORD = DEFAULT_PASSWORD;
