package com.parentalcontrol.child.ui.setup

import android.Manifest
import android.content.pm.PackageManager
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.parentalcontrol.child.network.AssociationCheckOutcome
import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.permissions.auditChildPermissions
import com.parentalcontrol.child.permissions.syncPermissionsWithBackend
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.SetupStage
import com.parentalcontrol.child.ui.pairing.BrandPurple
import com.parentalcontrol.child.ui.pairing.PermissionCheckHeroIllustration
import com.parentalcontrol.child.ui.pairing.SetupPage
import kotlinx.coroutines.delay

@Composable
fun InitialSetupScreen(
    storage: DeviceStorage,
    initialStage: SetupStage = SetupStage.STARTED,
    allowUnauthenticatedRecognized: Boolean = false,
    onStageChanged: (SetupStage) -> Unit = { storage.setupStage = it },
    onRevoked: (String) -> Unit = {}
) {
    val context = LocalContext.current
    var retry by remember { mutableIntStateOf(0) }
    var passed by remember { mutableStateOf<Boolean?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var checkStepText by remember { mutableStateOf("Verifying guardian connection...") }
    var checkProgress by remember { mutableFloatStateOf(0.15f) }

    suspend fun finishAuditWithMinimumDisplay(startedAtMs: Long) {
        checkStepText = "Checking device & OS compatibility..."
        checkProgress = 0.55f
        delay(650L)
        checkStepText = "Auditing required permissions..."
        checkProgress = 0.90f
        val audit = auditChildPermissions(context, storage)
        val remainingMs = 2200L - (System.currentTimeMillis() - startedAtMs)
        if (remainingMs > 0L) delay(remainingMs)
        checkProgress = 1f
        runCatching { syncPermissionsWithBackend(context, storage) }
        val effectiveStage = storage.setupStage
        val nextStage = when {
            !audit.allRequiredHandled -> SetupStage.PERMISSIONS_PENDING
            effectiveStage == SetupStage.COMPLETED || initialStage == SetupStage.COMPLETED || storage.hasCompletedBasicSetup ->
                SetupStage.COMPLETED
            effectiveStage in setOf(
                SetupStage.USAGE_SAFETY_PENDING,
                SetupStage.HIDE_ICON_PENDING,
                SetupStage.BASIC_COMPLETE_PENDING
            ) -> effectiveStage
            else -> SetupStage.USAGE_SAFETY_PENDING
        }
        onStageChanged(nextStage)
    }

    LaunchedEffect(retry, initialStage, allowUnauthenticatedRecognized) {
        val startedAtMs = System.currentTimeMillis()
        checkStepText = "Verifying guardian connection..."
        checkProgress = 0.15f
        passed = null
        errorMessage = null
        val internet = ContextCompat.checkSelfPermission(context, Manifest.permission.INTERNET) ==
            PackageManager.PERMISSION_GRANTED
        if (!internet) {
            onStageChanged(SetupStage.TEMPORARY_FAILURE)
            errorMessage = "Internet permission is required to verify device association."
            passed = false
            return@LaunchedEffect
        }
        if (allowUnauthenticatedRecognized) {
            passed = true
            return@LaunchedEffect
        }
        if (!storage.isPaired() || storage.getPendingPairAck() != null) {
            onStageChanged(SetupStage.TEMPORARY_FAILURE)
            errorMessage = "Check your internet connection and ask your guardian to verify the device association."
            passed = false
            return@LaunchedEffect
        }
        when (val outcome = ChildRestClient.instance.verifyAssociation(storage)) {
            is AssociationCheckOutcome.Associated -> finishAuditWithMinimumDisplay(startedAtMs)
            is AssociationCheckOutcome.TransientError,
            is AssociationCheckOutcome.ParentInactive -> {
                if (storage.hasCompletedBasicSetup && outcome is AssociationCheckOutcome.TransientError) {
                    // Do not restart or block already-completed setup on temporary network failure.
                    finishAuditWithMinimumDisplay(startedAtMs)
                } else {
                    onStageChanged(SetupStage.TEMPORARY_FAILURE)
                    errorMessage = when (outcome) {
                        is AssociationCheckOutcome.TransientError -> outcome.message
                        is AssociationCheckOutcome.ParentInactive -> outcome.message
                    }
                    passed = false
                }
            }
            is AssociationCheckOutcome.CredentialsInvalid -> {
                onStageChanged(SetupStage.TEMPORARY_FAILURE)
                errorMessage = "Device association is active, but local authentication credentials are invalid or revoked. Protected operations remain paused."
                passed = false
            }
            is AssociationCheckOutcome.AssociationUnbound -> {
                onRevoked(outcome.message)
            }
        }
    }

    SetupPage {
        PermissionCheckHeroIllustration()

        Spacer(Modifier.height(28.dp))

        when (passed) {
            null -> {
                Text(
                    text = "Checking necessary permissions, DO NOT touch the screen till the process is finished.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = Color(0xFF334155),
                    textAlign = TextAlign.Center,
                    lineHeight = 22.sp,
                    modifier = Modifier.padding(horizontal = 16.dp)
                )
                Text(
                    text = checkStepText,
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandPurple,
                    fontWeight = FontWeight.Medium,
                    textAlign = TextAlign.Center
                )
                Spacer(Modifier.height(12.dp))
                LinearProgressIndicator(
                    progress = { checkProgress },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp)
                        .height(10.dp)
                        .clip(RoundedCornerShape(5.dp)),
                    color = BrandPurple,
                    trackColor = Color(0xFFE0E7FF)
                )
            }
            true -> {
                Text(
                    text = "Initial setup complete",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                    color = BrandPurple,
                    textAlign = TextAlign.Center
                )
                Text(
                    text = "This device is linked and ready for protection.",
                    textAlign = TextAlign.Center,
                    color = Color(0xFF64748B),
                    fontSize = 15.sp
                )
            }
            false -> {
                Text(
                    text = "Setup check incomplete",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                    color = Color(0xFFE53935)
                )
                Text(
                    text = errorMessage ?: "Check your internet connection and ask your guardian to verify the device association.",
                    textAlign = TextAlign.Center,
                    color = Color(0xFF64748B),
                    fontSize = 15.sp,
                    lineHeight = 22.sp
                )
                Spacer(Modifier.height(16.dp))
                Button(
                    onClick = { retry++ },
                    modifier = Modifier.height(48.dp),
                    shape = RoundedCornerShape(24.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("Retry check", fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}
