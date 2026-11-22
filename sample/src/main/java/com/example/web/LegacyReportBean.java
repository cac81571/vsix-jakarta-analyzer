package com.example.web;

import com.example.dao.CustomerDao;
import jakarta.faces.bean.ManagedBean;
import jakarta.faces.bean.RequestScoped;
import jakarta.faces.bean.ManagedProperty;

@ManagedBean(name = "legacyReport")
@RequestScoped
public class LegacyReportBean {

    @ManagedProperty("#{customerDao}")
    private CustomerDao customerDao;

    public void export() {
        customerDao.findAll();
    }
}
