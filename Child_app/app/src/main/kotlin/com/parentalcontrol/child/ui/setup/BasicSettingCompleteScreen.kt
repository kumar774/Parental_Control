package com.parentalcontrol.child.ui.setup

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.parentalcontrol.child.permissions.openOemAutoStartSettings
import com.parentalcontrol.child.permissions.setAppIconHidden
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.ui.pairing.BrandPurple

@Composable
fun HideIconScreen(
    storage: DeviceStorage,
    isFromDashboard: Boolean = false,
    onDone: () -> Unit
) {
    BackHandler(enabled = isFromDashboard) { onDone() }
    val context = LocalContext.current
    var isHidden by remember { mutableStateOf(storage.isAppIconHidden) }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (isFromDashboard) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onDone) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
                }
                Spacer(Modifier.width(4.dp))
                Text("Hide Icon", fontWeight = FontWeight.Bold, fontSize = 18.sp, color = Color(0xFF0F172A))
            }
        } else {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDone) {
                    Text("Skip", color = BrandPurple, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = Color.White,
            border = BorderStroke(1.5.dp, BrandPurple.copy(alpha = 0.25f))
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(BrandPurple),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Security, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text("Child Guard", fontSize = 12.sp, color = Color(0xFF334155))
                }
                Icon(Icons.AutoMirrored.Filled.ArrowForward, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(28.dp))
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(Color(0xFF1E88E5)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Wifi, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text("Wi-Fi", fontSize = 12.sp, color = Color(0xFF334155))
                }
            }
        }
        Spacer(Modifier.height(18.dp))
        Text("Hide Icon", fontWeight = FontWeight.Bold, fontSize = 20.sp, color = Color(0xFF0F172A))
        Spacer(Modifier.height(16.dp))
        if (isFromDashboard) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                color = Color.White,
                border = BorderStroke(1.dp, Color(0xFFE2E8F0))
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Hide Icon", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF0F172A))
                        Spacer(Modifier.height(2.dp))
                        Text("Hide Child Guard icon on this device", fontSize = 12.sp, color = Color(0xFF64748B))
                    }
                    Switch(
                        checked = isHidden,
                        onCheckedChange = { newValue ->
                            setAppIconHidden(context, storage, newValue)
                            isHidden = newValue
                        },
                        colors = SwitchDefaults.colors(
                            checkedThumbColor = Color.White,
                            checkedTrackColor = BrandPurple,
                            uncheckedThumbColor = Color.White,
                            uncheckedTrackColor = Color(0xFFCBD5E1),
                            uncheckedBorderColor = Color.Transparent
                        )
                    )
                }
            }
            Spacer(Modifier.height(14.dp))
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = Color.White,
            border = BorderStroke(1.dp, Color(0xFFE2E8F0))
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("Tips", fontWeight = FontWeight.Bold, fontSize = 14.sp, color = BrandPurple)
                Spacer(Modifier.height(12.dp))
                Text("• How Hiding Works", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(6.dp))
                Text(
                    text = "After hiding, the Child Guard icon on the home screen will appear as \"Wi-Fi\". When your child taps it, the system network settings page will open.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF475569)
                )
                Spacer(Modifier.height(10.dp))
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(BrandPurple.copy(alpha = 0.08f))
                        .padding(12.dp)
                ) {
                    Text(
                        text = "To make it harder for your child to find it, you can move the \"Wi-Fi\" icon into a folder with system apps.",
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                        color = Color(0xFF475569)
                    )
                }
                Spacer(Modifier.height(14.dp))
                Text("• How to Open the Hidden App", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(6.dp))
                Text(
                    text = "You can open \"Child Guard for Parent\" on the parent device, go to \"Device > Find Child's App,\" and follow the steps on the page to open the child's app.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF475569)
                )
            }
        }
        if (!isFromDashboard) {
            Spacer(Modifier.weight(1f))
            Button(
                onClick = {
                    setAppIconHidden(context, storage, true)
                    onDone()
                },
                modifier = Modifier.fillMaxWidth().height(50.dp),
                shape = RoundedCornerShape(25.dp),
                colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
            ) {
                Text("Hide and continue", fontSize = 15.sp, fontWeight = FontWeight.Bold)
            }
            Spacer(Modifier.height(12.dp))
        } else {
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
fun BasicSettingCompleteScreen(onComplete: () -> Unit) {
    val context = LocalContext.current
    var showKeepaliveGuide by remember { mutableStateOf(false) }

    if (showKeepaliveGuide) {
        KeepaliveGuideDialog(
            onDismiss = { showKeepaliveGuide = false },
            onOpenSettings = {
                showKeepaliveGuide = false
                openOemAutoStartSettings(context)
            }
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.White)
            .systemBarsPadding()
            .padding(horizontal = 24.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(32.dp))
        Box(
            modifier = Modifier
                .size(110.dp)
                .clip(CircleShape)
                .background(BrandPurple.copy(alpha = 0.12f)),
            contentAlignment = Alignment.Center
        ) {
            Icon(Icons.Default.CheckCircle, contentDescription = null, tint = Color(0xFF10B981), modifier = Modifier.size(64.dp))
        }
        Spacer(Modifier.height(28.dp))
        Text(
            text = "You have completed basic setting",
            fontWeight = FontWeight.Bold,
            fontSize = 20.sp,
            color = Color(0xFF0F172A),
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(14.dp))
        Text(
            text = "To let Child Guard work better and let you better supervise this device, we suggest that you check related articles and set Child Guard up so it won't be shut down and keep running on this device.",
            fontSize = 13.sp,
            lineHeight = 20.sp,
            color = Color(0xFF475569)
        )
        Spacer(Modifier.height(16.dp))
        Row(modifier = Modifier.fillMaxWidth()) {
            Text(
                text = "See how to set up a keepalive setting",
                color = BrandPurple,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.clickable { showKeepaliveGuide = true }
            )
        }
        Spacer(Modifier.weight(1f))
        Button(
            onClick = onComplete,
            modifier = Modifier.fillMaxWidth().height(50.dp),
            shape = RoundedCornerShape(25.dp),
            colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
        ) {
            Text("Complete", fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(8.dp))
    }
}
