// Helpers
export { uuidSchema } from './helpers/uuid.js';
export { isoDateSchema } from './helpers/iso-date.js';
export { geoPointSchema } from './helpers/geo.js';
export { timestampsSchema, softDeleteSchema } from './helpers/common.js';
export { SIGNATURE_URL_PATTERN, signatureUrlSchema } from './helpers/signature-url.js';
export {
  normalizeRoPhone,
  normalizePhoneForStorage,
  phoneFieldSchema,
} from './helpers/phone-normalize.js';

// Entity schemas
export { createFarmSchema, updateFarmSchema } from './schemas/farm.schema.js';

export { createOrganizationSchema } from './schemas/organization.schema.js';
export type { CreateOrganizationInput } from './schemas/organization.schema.js';

export {
  featureKeySchema,
  featureOverridesSchema,
  updateOrgFeaturesSchema,
} from './schemas/features.schema.js';
export type { UpdateOrgFeaturesInput } from './schemas/features.schema.js';

export { seasonYearSchema, seasonQuerySchema, closeSeasonSchema } from './schemas/season.schema.js';
export type { SeasonQuery, CloseSeasonInput } from './schemas/season.schema.js';

export {
  userRoleSchema,
  userSchema,
  createUserSchema,
  updateUserSchema,
  setTransporterBeneficiariesSchema,
} from './schemas/user.schema.js';
export type { SetTransporterBeneficiariesInput } from './schemas/user.schema.js';

export {
  updateProfileLocaleSchema,
  updateProfileSchema,
  changePasswordSchema,
} from './schemas/profile.schema.js';

export {
  parcelSchema,
  harvestStatusSchema,
  cropTypeSchema,
  createParcelSchema,
  updateParcelSchema,
  importParcelSchema,
  importParcelsSchema,
} from './schemas/parcel.schema.js';

export { overrideBalesSchema, transferToDepotSchema } from './schemas/parcel-bale.schema.js';

export {
  machineTypeSchema,
  fuelTypeSchema,
  machineSchema,
  createMachineSchema,
  updateMachineSchema,
} from './schemas/machine.schema.js';

export {
  tripStatusSchema,
  tripSchema,
  nextIterationDtoSchema,
  loaderRecallResponseSchema,
} from './schemas/trip.schema.js';

export {
  MAX_FUEL_LITERS_PER_LOG,
  MAX_BALES_PER_LOAD,
  MAX_BALES_PER_PRODUCTION,
} from './helpers/quantity-caps.js';

export { baleLoadSchema, createBaleLoadSchema } from './schemas/bale-load.schema.js';

export {
  baleProductionSchema,
  createBaleProductionSchema,
} from './schemas/bale-production.schema.js';

export {
  fuelLogSchema,
  createFuelLogSchema,
  updateFuelLogSchema,
} from './schemas/fuel-log.schema.js';

export {
  consumableTypeSchema,
  consumableLogSchema,
  createConsumableLogSchema,
  updateConsumableLogSchema,
} from './schemas/consumable-log.schema.js';

export {
  deliveryDestinationSchema,
  createDeliveryDestinationSchema,
  updateDeliveryDestinationSchema,
} from './schemas/delivery-destination.schema.js';

export {
  documentTypeSchema,
  documentStatusSchema,
  documentSchema,
  cmrScanKindSchema,
} from './schemas/document.schema.js';
export type { CmrScanKind } from './schemas/document.schema.js';

export {
  alertCategorySchema,
  alertSeveritySchema,
  alertSchema,
  createAlertSchema,
} from './schemas/alert.schema.js';

export { auditOperationSchema, auditLogSchema } from './schemas/audit-log.schema.js';

export {
  assignmentPrioritySchema,
  assignmentStatusSchema,
  taskAssignmentSchema,
  createTaskAssignmentSchema,
  updateAssignmentStatusSchema,
  updateTaskAssignmentSchema,
} from './schemas/task-assignment.schema.js';

export {
  parcelDailyStatusSchema,
  upsertParcelDailyStatusSchema,
} from './schemas/parcel-daily-status.schema.js';

export {
  portalCodeSchema,
  createTripRequestSchema,
  createBeneficiaryRequestSchema,
  createTransporterRequestSchema,
  beneficiaryOrderSettingsSchema,
  verifyPortalCodeSchema,
  signTripSchema,
  updateOrgRequestSettingsSchema,
  confirmTripRequestSchema,
  cancelTripRequestSchema,
  updateTripRequestSchema,
} from './schemas/trip-request.schema.js';
export type {
  CreateTripRequestInput,
  CreateBeneficiaryRequestInput,
  CreateTransporterRequestInput,
  BeneficiaryOrderSettingsInput,
  VerifyPortalCodeInput,
  SignTripInput,
  UpdateOrgRequestSettingsInput,
  UpdateTripRequestInput,
} from './schemas/trip-request.schema.js';

export {
  createBeneficiarySchema,
  updateBeneficiarySchema,
  verifyBeneficiaryPinSchema,
} from './schemas/beneficiary.schema.js';
export type {
  CreateBeneficiaryInput,
  UpdateBeneficiaryInput,
  VerifyBeneficiaryPinInput,
} from './schemas/beneficiary.schema.js';

export {
  portalPinSchema,
  createBeneficiaryContactSchema,
  updateBeneficiaryContactSchema,
  createBeneficiaryTruckSchema,
  updateBeneficiaryTruckSchema,
  createBeneficiaryDriverSchema,
  updateBeneficiaryDriverSchema,
} from './schemas/beneficiary-records.schema.js';
export type {
  CreateBeneficiaryContactInput,
  UpdateBeneficiaryContactInput,
  CreateBeneficiaryTruckInput,
  UpdateBeneficiaryTruckInput,
  CreateBeneficiaryDriverInput,
  UpdateBeneficiaryDriverInput,
} from './schemas/beneficiary-records.schema.js';

// DTO schemas
export { tripCreateDtoSchema } from './dtos/trip-create.schema.js';

export {
  startLoadingSchema,
  completeLoadingSchema,
  departSchema,
  arriveSchema,
  startDeliverySchema,
  confirmDeliverySchema,
  startDepotUnloadSchema,
  confirmDepotDeliverySchema,
  completeSchema,
  cancelSchema,
  forceStatusSchema,
  disputeSchema,
  resolveDisputeSchema,
  registerLoadSchema,
} from './dtos/trip-transition.schema.js';

export {
  syncMutationSchema,
  syncPushRequestSchema,
  syncPullRequestSchema,
} from './dtos/sync-payload.schema.js';

export {
  mobileLogEntrySchema,
  mobileLogIngestSchema,
  type MobileLogIngestDto,
  type MobileLogEntryDto,
} from './schemas/mobile-log-ingest.schema.js';

export {
  broadcastNotificationSchema,
  type BroadcastNotificationDto,
} from './schemas/mobile-notification.schema.js';

export {
  otaStateSchema,
  releaseStatusSchema,
  otaTargetKindSchema,
  deviceOtaReportSchema,
  deviceCommandReportSchema,
  remoteCommandTypeSchema,
  deviceRemoteCommandReportSchema,
  createRemoteCommandSchema,
  type CreateRemoteCommandInput,
  deviceCheckinSchema,
  createReleaseSchema,
  updateReleaseSchema,
  createDeploymentSchema,
  updateDeviceSchema,
  setDeviceTailscaleSchema,
  setDeviceSmsGatewaySchema,
  testSmsSchema,
  updateTailscaleSettingsSchema,
  type DeviceCheckinInput,
  type CreateReleaseInput,
  type UpdateReleaseInput,
  type CreateDeploymentInput,
  type UpdateDeviceInput,
  type SetDeviceTailscaleInput,
  type SetDeviceSmsGatewayInput,
  type TestSmsInput,
  type UpdateTailscaleSettingsInput,
} from './schemas/fleet.schema.js';

export {
  adminSimulatePushSchema,
  type AdminSimulatePushDto,
} from './schemas/admin-simulate-push.schema.js';

export {
  dashboardOverviewSchema,
  productionReportSchema,
  costReportSchema,
  antiFraudReportSchema,
} from './dtos/dashboard.schema.js';

export {
  fieldReportSchema,
  farmReportSchema,
  depotReportSchema,
  reportTimelinePointSchema,
  reportQuerySchema,
  truckDistanceQuerySchema,
  operatorDistanceQuerySchema,
  connectedHoursQuerySchema,
  connectedHoursRowSchema,
  connectedHoursReportSchema,
} from './dtos/reports.schema.js';
export type {
  ReportQuery,
  TruckDistanceQuery,
  OperatorDistanceQuery,
  ConnectedHoursQuery,
} from './dtos/reports.schema.js';
export {
  swathTypeSchema,
  moistureReadingKindSchema,
  updateMeteoSettingsSchema,
  createHarvestEventSchema,
  updateHarvestEventSchema,
  createMoistureReadingSchema,
  meteoParcelQuerySchema,
  meteoWeatherQuerySchema,
  meteoAlertsQuerySchema,
  updateMeteoAlertSettingsSchema,
  meteoAlertEvaluateQuerySchema,
} from './schemas/meteo.schema.js';
export type {
  UpdateMeteoSettingsInput,
  CreateHarvestEventInput,
  UpdateHarvestEventInput,
  CreateMoistureReadingInput,
  MeteoWeatherQuery,
  UpdateMeteoAlertSettingsInput,
} from './schemas/meteo.schema.js';
